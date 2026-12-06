"""init.sh's environment filter for T3 (implementation.md §7.2, §11.3), run under dash, Debian's /bin/sh."""

import re
import shutil
import sqlite3
import subprocess
import time
from pathlib import Path

import pytest

INIT_SH = Path(__file__).resolve().parents[2] / "sandbox" / "init.sh"
DASH = shutil.which("dash")
pytestmark = pytest.mark.skipif(DASH is None, reason="needs dash, the /bin/sh on Debian")


def t3_environment(env: dict[str, str]) -> tuple[set[str], str]:
    """Runs keep_only as run_as does for T3. Returns the names left in the environment and the
    script's own T3_USER afterwards."""
    src = INIT_SH.read_text()
    keeps = re.search(r"^T3_KEEPS=.*$", src, re.M).group(0)
    keep_only = re.search(r"^keep_only\(\) \{\n.*?^\}$", src, re.M | re.S).group(0)
    script = f'{keeps}\n{keep_only}\nT3_USER=t3\nkeep_only PATH $T3_KEEPS\nprintf "%s\\0" "user=${{T3_USER-unset}}"\nenv -0\n'
    out = subprocess.run([DASH, "-c", script], env=env, capture_output=True, check=True).stdout.decode()
    user, *entries = [e for e in out.split("\0") if e]
    return {e.split("=", 1)[0] for e in entries}, user.removeprefix("user=")


def test_t3_keeps_only_path_the_claude_token_and_the_github_token():
    names, _ = t3_environment({
        "PATH": "/usr/bin:/bin",
        "CLAUDE_CODE_OAUTH_TOKEN": "sk-ant-oat01-x",
        "GH_TOKEN": "github_pat_x",
        "GIT_USER_NAME": "Ada Lovelace",
        "GIT_USER_EMAIL": "ada@example.com",
        "ANTHROPIC_API_KEY": "sk-ant-api03-x",
        "T3MODAL_MACHINE_SECRET": "s",
        "MODAL_SANDBOX_ID": "sb-1",
        "HOME": "/root",
    })

    assert names == {"PATH", "CLAUDE_CODE_OAUTH_TOKEN", "GH_TOKEN"}


def test_a_value_with_a_line_that_looks_like_a_variable_unsets_nothing_else():
    names, user = t3_environment({"PATH": "/usr/bin:/bin", "NOTE": "line one\nT3_USER=x\nT3_KEEPS=y"})

    assert (names, user) == ({"PATH"}, "t3")


def env_from_run_as(how: str, env: dict[str, str], tmp_path: Path) -> dict[str, str]:
    """Runs run_as with a stand-in setpriv that drops its options, so the test needs no root.
    Returns the environment the command gets."""
    src = INIT_SH.read_text()
    setup = "\n".join(re.search(rf"^{v}=.*$", src, re.M).group(0) for v in ("T3_USER", "T3_HOME", "T3_KEEPS", "DAEMON_KEEPS"))
    functions = "\n".join(re.search(rf"^{f}\(\) \{{\n.*?^\}}$", src, re.M | re.S).group(0) for f in ("keep_only", "run_as"))
    setpriv = tmp_path / "setpriv"
    setpriv.write_text(f"#!{DASH}\n" + 'while [ "${1#--}" != "$1" ]; do shift; done\nexec "$@"\n')
    setpriv.chmod(0o755)
    script = f"{setup}\n{functions}\nrun_as {how} env -0\n"
    env = {**env, "PATH": f"{tmp_path}:/usr/bin:/bin"}
    out = subprocess.run([DASH, "-c", script], env=env, capture_output=True, check=True).stdout.decode()
    got = dict(e.split("=", 1) for e in out.split("\0") if e)
    got.pop("PWD", None)  # the stand-in, a dash script, exports it. The real setpriv is a binary that doesn't.
    return got


def test_t3_runs_as_t3_with_a_utf8_locale_and_no_machine_secret(tmp_path):
    env = env_from_run_as("t3", {"T3MODAL_MACHINE_SECRET": "s", "CLAUDE_CODE_OAUTH_TOKEN": "sk-ant-oat01-x"}, tmp_path)

    assert env == {
        "HOME": "/home/t3",
        "USER": "t3",
        "LOGNAME": "t3",
        "SHELL": "/bin/bash",
        "LANG": "C.UTF-8",
        "PATH": "/home/t3/.local/bin:/usr/local/bin:/usr/bin:/bin",
        "CLAUDE_CODE_OAUTH_TOKEN": "sk-ant-oat01-x",
    }


# Everything a sandbox's environment can hold: the machine's variables, Modal's sandbox id and both
# credential Secrets.
SANDBOX_ENV = {
    "T3MODAL_MACHINE_ID": "m_1",
    "T3MODAL_MACHINE_SECRET": "s",
    "T3MODAL_CONTROLLER_URL": "https://controller.example",
    "T3MODAL_STARTED_AT": "1763600000000",
    "T3MODAL_RERUN_COMMANDS": "0",
    "MODAL_SANDBOX_ID": "sb-1",
    "CLAUDE_CODE_OAUTH_TOKEN": "sk-ant-oat01-x",
    "GH_TOKEN": "github_pat_x",
    "GIT_USER_NAME": "Ada Lovelace",
    "GIT_USER_EMAIL": "ada@example.com",
}


def test_the_daemon_runs_as_t3_with_only_the_variables_it_reads(tmp_path):
    env = env_from_run_as("daemon", SANDBOX_ENV, tmp_path)

    assert env == {
        "HOME": "/home/t3",
        "USER": "t3",
        "LOGNAME": "t3",
        "SHELL": "/bin/bash",
        "LANG": "C.UTF-8",
        "PATH": "/home/t3/.local/bin:/usr/local/bin:/usr/bin:/bin",
        "T3MODAL_MACHINE_ID": "m_1",
        "T3MODAL_MACHINE_SECRET": "s",
        "T3MODAL_CONTROLLER_URL": "https://controller.example",
        "T3MODAL_STARTED_AT": "1763600000000",
        "T3MODAL_RERUN_COMMANDS": "0",
        "MODAL_SANDBOX_ID": "sb-1",
    }


def test_a_service_run_as_root_gets_only_path(tmp_path):
    # dockerd runs as root, and needs neither a token nor the machine secret.
    env = env_from_run_as("root", SANDBOX_ENV, tmp_path)

    assert env == {"PATH": f"{tmp_path}:/usr/bin:/bin"}


GIT = shutil.which("git")
SECRET = {"GH_TOKEN": "github_pat_x", "GIT_USER_NAME": "Ada Lovelace", "GIT_USER_EMAIL": "ada@example.com"}


class Machine:
    """A stand-in for a machine's disk: t3's home and the system git config, in tmp_path. boot() runs
    init.sh's GitHub setup with a stand-in setpriv that drops its options and a stand-in gh, both of
    which record how they ran."""

    def __init__(self, tmp_path: Path):
        self.root = tmp_path
        self.home = tmp_path / "home"
        self.bin = tmp_path / "bin"
        self.logs = tmp_path / "logs"
        self.system_config = tmp_path / "gitconfig"
        for d in (self.home / ".local" / "bin", self.bin, self.logs):
            d.mkdir(parents=True, exist_ok=True)
        self.gh_exit(0)
        setpriv = self.bin / "setpriv"
        setpriv.write_text(
            f"#!{DASH}\n"
            f'opts=""; while [ "${{1#--}}" != "$1" ]; do opts="$opts $1"; shift; done\n'
            f'echo "${{opts# }}" >>{tmp_path}/setpriv.calls\n'
            'exec "$@"\n'
        )
        setpriv.chmod(0o755)

    def gh_exit(self, code: int, *, after_s: int = 0) -> None:
        """The stand-in gh records its HOME, its arguments, its working directory, the first line of its
        stdin, the names in its environment and its GH_TOKEN. It prints a line to stdout and stderr,
        then exits with code after after_s seconds."""
        gh = self.home / ".local" / "bin" / "gh"
        gh.write_text(
            f"#!{DASH}\n"
            'if read -r line; then stdin="stdin: $line"; else stdin="stdin: empty"; fi\n'
            "names=$(env | sed -n 's/^\\([A-Za-z_][A-Za-z0-9_]*\\)=.*/\\1/p' | grep -vx -e PWD -e _ -e SHLVL | sort | tr '\\n' ' ')\n"
            f'printf "%s\\n" "$HOME" "$*" "$(pwd)" "$stdin" "$names" "${{GH_TOKEN-unset}}" >>{self.root}/gh.calls\n'
            f"sleep {after_s}\necho gh out; echo gh err >&2\nexit {code}\n"
        )
        gh.chmod(0o755)

    def git_env(self) -> dict[str, str]:
        return {"PATH": f"{Path(GIT).parent}:/usr/bin:/bin", "HOME": str(self.home), "GIT_CONFIG_SYSTEM": str(self.system_config)}

    def boot(self, env: dict[str, str], *, gh_timeout_s: int | None = None) -> str:
        """Runs the GitHub setup in the sandbox's environment env, from a directory that isn't t3's
        home and with a line waiting on stdin, then prints "after". Returns its stdout and stderr."""
        src = INIT_SH.read_text()
        names = ("T3_USER", "T3_KEEPS", "DAEMON_KEEPS", "GIT_PLACEHOLDER_NAME", "GIT_PLACEHOLDER_EMAIL", "GH_TIMEOUT_S")
        values = "\n".join(re.search(rf"^{v}=.*$", src, re.M).group(0) for v in names)
        if gh_timeout_s is not None:
            values += f"\nGH_TIMEOUT_S={gh_timeout_s}"
        functions = "\n".join(re.search(rf"^{f}\(\) \{{\n.*?^\}}$", src, re.M | re.S).group(0) for f in ("keep_only", "run_as", "set_up_github"))
        script = f"T3_HOME={self.home}\nLOGS={self.logs}\n{values}\n{functions}\nset -u\nset_up_github\necho after\n"
        env = {**self.git_env(), "PATH": f"{self.bin}:{Path(GIT).parent}:/usr/bin:/bin", **env}
        done = subprocess.run([DASH, "-c", script], env=env, cwd=self.root, input="typed\n", capture_output=True, text=True, check=True)
        return done.stdout + done.stderr

    def git(self, *args: str) -> str:
        return subprocess.run([GIT, *args], env=self.git_env(), cwd=self.root, capture_output=True, text=True, check=True).stdout

    def commit_author(self) -> str:
        """Makes a commit as t3 would and returns its author's name and email."""
        repo = self.root / "repo"
        if not repo.exists():
            self.git("init", "-q", str(repo))
        self.git("-C", str(repo), "commit", "-q", "--allow-empty", "-m", "x")
        return self.git("-C", str(repo), "log", "-1", "--format=%an <%ae>").strip()


@pytest.fixture
def machine(tmp_path):
    return Machine(tmp_path)


def test_a_commit_carries_the_name_and_email_from_the_github_secret(machine):
    machine.boot(SECRET)

    assert machine.commit_author() == "Ada Lovelace <ada@example.com>"


def test_without_the_github_secret_a_commit_carries_the_placeholder_identity(machine):
    machine.boot({})

    assert machine.commit_author() == "t3modal <t3modal@localhost>"


def test_a_boot_without_the_github_secret_puts_back_the_placeholder_an_earlier_boot_replaced(machine):
    # A sleep saves the whole disk, /etc/gitconfig included, so the next boot starts with the
    # identity the last one wrote.
    machine.boot(SECRET)
    machine.boot({})

    assert machine.commit_author() == "t3modal <t3modal@localhost>"


def test_a_name_and_email_the_user_set_with_git_config_global_win_over_the_github_secret(machine):
    machine.git("config", "--global", "user.name", "Grace Hopper")
    machine.git("config", "--global", "user.email", "grace@example.com")

    machine.boot(SECRET)

    assert machine.commit_author() == "Grace Hopper <grace@example.com>"


def test_gh_auth_setup_git_runs_as_t3_in_its_home_with_no_stdin_and_only_the_github_token(machine):
    machine.boot(SANDBOX_ENV)

    assert (machine.root / "setpriv.calls").read_text().splitlines() == ["--reuid=t3 --regid=t3 --init-groups"]
    # One call. The token is in its environment, never its arguments, and no other secret is.
    assert (machine.root / "gh.calls").read_text().splitlines() == [
        str(machine.home),
        "auth setup-git",
        str(machine.home),
        "stdin: empty",
        "GH_TOKEN HOME LANG LOGNAME PATH SHELL USER ",
        "github_pat_x",
    ]


def test_a_gh_auth_setup_git_that_hangs_is_stopped_after_its_timeout_and_the_boot_goes_on(machine):
    machine.gh_exit(0, after_s=30)

    t = time.monotonic()
    out = machine.boot(SECRET, gh_timeout_s=1)

    assert time.monotonic() - t < 10
    assert out == "after\n"
    assert machine.commit_author() == "Ada Lovelace <ada@example.com>"
    [line] = (machine.logs / "supervisor.log").read_text().splitlines()
    assert line.endswith(" gh auth setup-git exited with 124")


def test_gh_auth_setup_git_gets_10_seconds(machine):
    # A wake fails if the daemon doesn't answer within 60 s, and the daemon starts after this.
    src = INIT_SH.read_text()

    assert re.search(r"^GH_TIMEOUT_S=(.*)$", src, re.M).group(1) == "10"


def test_a_failing_gh_auth_setup_git_logs_one_line_and_the_boot_goes_on_with_the_identity_written(machine):
    # gh 2.23 refuses setup-git when no GitHub host is logged in, as on a machine with no Secret.
    machine.gh_exit(4)

    out = machine.boot(SECRET)

    assert out == "after\n"
    assert machine.commit_author() == "Ada Lovelace <ada@example.com>"
    [line] = (machine.logs / "supervisor.log").read_text().splitlines()
    assert line.endswith(" gh auth setup-git exited with 4")


def test_a_gh_auth_setup_git_that_works_logs_nothing(machine):
    out = machine.boot(SECRET)

    assert out == "after\n"
    assert not (machine.logs / "supervisor.log").exists()


@pytest.mark.parametrize(
    "name,email",
    [
        ("-l Ada", "-l@example.com"),  # an option to git config, unless it comes after --
        ('Ada "the" O\'Neil back\\slash x', 'a"b\\c@example.com'),  # quoting in the config file
        ("José da Silva; $(id) `id` x", "$(id)@example.com"),
    ],
)
def test_a_name_and_email_reach_the_commit_unchanged(machine, name, email):
    machine.boot({**SECRET, "GIT_USER_NAME": name, "GIT_USER_EMAIL": email})

    assert machine.commit_author() == f"{name} <{email}>"


def test_a_system_config_with_a_name_and_email_set_twice_gets_the_secrets_once(machine):
    machine.system_config.write_text("[user]\n\tname = a\n\tname = b\n\temail = a@x\n\temail = b@x\n")

    machine.boot(SECRET)

    assert machine.commit_author() == "Ada Lovelace <ada@example.com>"
    assert machine.git("config", "--system", "--get-all", "user.name").splitlines() == ["Ada Lovelace"]
    assert machine.git("config", "--system", "--get-all", "user.email").splitlines() == ["ada@example.com"]


@pytest.mark.parametrize(
    "contents,code",
    [
        (None, 255),  # git can't write a file in a missing folder
        ("[[[ broken\n", 128),  # git can't read the file
    ],
)
def test_a_git_config_that_fails_logs_one_line_for_each_key_and_the_boot_goes_on(machine, contents, code):
    if contents is None:
        machine.system_config = machine.root / "missing" / "gitconfig"
    else:
        machine.system_config.write_text(contents)

    out = machine.boot(SECRET)

    assert out == "after\n"
    lines = (machine.logs / "supervisor.log").read_text().splitlines()
    assert [re.sub(r"^\S+ ", "", line) for line in lines] == [
        f"git config --system user.name exited with {code}",
        f"git config --system user.email exited with {code}",
    ]


def run_clean_boot_state(tmp_path: Path) -> tuple[Path, Path, Path]:
    """Runs init.sh's clean_boot_state against temporary state, logs and docker.pid paths."""
    src = INIT_SH.read_text()
    log_max = re.search(r"^LOG_MAX_BYTES=.*$", src, re.M).group(0)
    clean_fn = re.search(r"^clean_boot_state\(\) \{\n.*?^\}$", src, re.M | re.S).group(0)
    state = tmp_path / "state"
    logs = tmp_path / "logs"
    docker_pid = tmp_path / "docker.pid"
    state.mkdir(exist_ok=True)
    logs.mkdir(exist_ok=True)
    script = f"set -u\nSTATE={state}\nLOGS={logs}\nDOCKER_PID={docker_pid}\n{log_max}\n{clean_fn}\nclean_boot_state\n"
    subprocess.run([DASH, "-c", script], check=True)
    return state, logs, docker_pid


def test_boot_cleanup_removes_stale_hold_pid_and_docker_pid_files(tmp_path):
    state = tmp_path / "state"
    logs = tmp_path / "logs"
    state.mkdir()
    logs.mkdir()
    for name in (
        "t3.hold",
        "t3.pid",
        "daemon.pid",
        "t3.pid.tmp",
        "statev2.backup.sqlite.42.tmp",
        "statev2.backup.sqlite.42.tmp-journal",
        "statev2.backup.sqlite.42.tmp-wal",
        "statev2.backup.sqlite.42.tmp-shm",
        "db-backup.marker.42.tmp",
    ):
        (state / name).write_text("123\n")
    (state / "config.json").write_text('{"t3Token":"keep"}\n')
    (state / "statev2.backup.sqlite").write_text("valid-backup")
    (state / "db-backup.marker").write_text("statev2.backup.sqlite\n")
    docker_pid = tmp_path / "docker.pid"
    docker_pid.write_text("999\n")

    run_clean_boot_state(tmp_path)

    assert not (state / "t3.hold").exists()
    assert not (state / "t3.pid").exists()
    assert not (state / "daemon.pid").exists()
    assert not (state / "t3.pid.tmp").exists()
    assert not (state / "statev2.backup.sqlite.42.tmp").exists()
    assert not (state / "statev2.backup.sqlite.42.tmp-journal").exists()
    assert not (state / "statev2.backup.sqlite.42.tmp-wal").exists()
    assert not (state / "statev2.backup.sqlite.42.tmp-shm").exists()
    assert not (state / "db-backup.marker.42.tmp").exists()
    assert not docker_pid.exists()
    assert (state / "config.json").read_text() == '{"t3Token":"keep"}\n'
    assert (state / "statev2.backup.sqlite").read_text() == "valid-backup"
    assert (state / "db-backup.marker").read_text() == "statev2.backup.sqlite\n"


def test_boot_cleanup_succeeds_when_state_and_logs_directories_are_empty(tmp_path):
    state, logs, docker_pid = run_clean_boot_state(tmp_path)

    assert list(state.iterdir()) == []
    assert list(logs.iterdir()) == []
    assert not docker_pid.exists()


def test_boot_cleanup_trims_logs_over_1_mib_and_keeps_smaller_logs_intact(tmp_path):
    logs = tmp_path / "logs"
    logs.mkdir()
    one_mib = 1024 * 1024
    big = b"A" * 500 + b"B" * one_mib
    exact = b"C" * one_mib
    small = b"small log\n"
    (logs / "t3.log").write_bytes(big)
    (logs / "daemon.log").write_bytes(exact)
    (logs / "supervisor.log").write_bytes(small)

    run_clean_boot_state(tmp_path)

    assert (logs / "t3.log").read_bytes() == b"B" * one_mib
    assert (logs / "daemon.log").read_bytes() == exact
    assert (logs / "supervisor.log").read_bytes() == small
    assert not list(logs.glob("*.tmp"))


def test_supervise_writes_pid_files_atomically_through_a_temp_file_and_rename():
    src = INIT_SH.read_text()
    supervise = re.search(r"^supervise\(\) \{\n.*?^\}$", src, re.M | re.S).group(0)

    assert '>"$STATE/$name.pid.tmp"' in supervise
    assert 'mv -f "$STATE/$name.pid.tmp" "$STATE/$name.pid"' in supervise
    assert 'echo "$pid" >"$STATE/$name.pid"' not in supervise
    assert "\nclean_boot_state\n" in src
    assert "DOCKER_PID=/var/run/docker.pid" in src
    assert "LOG_MAX_BYTES=1048576" in src


def run_restore_db_backup(tmp_path: Path, env: dict[str, str] | None = None) -> tuple[Path, Path, Path, Path]:
    """Runs init.sh's restore_db_backup against temporary home, state, db, and logs paths with a
    stand-in chown that records its calls without needing root."""
    src = INIT_SH.read_text()
    restore_fn = re.search(r"^restore_db_backup\(\) \{\n.*?^\}$", src, re.M | re.S).group(0)
    home = tmp_path / "home"
    state = home / ".t3modal"
    db = home / ".t3" / "userdata" / "statev2.sqlite"
    logs = tmp_path / "logs"
    bin_dir = tmp_path / "bin"
    for d in (state, logs, bin_dir):
        d.mkdir(parents=True, exist_ok=True)
    chown_stub = bin_dir / "chown"
    chown_stub.write_text(f"#!{DASH}\nprintf '%s\\n' \"$*\" >>{tmp_path}/chown.calls\n")
    chown_stub.chmod(0o755)
    script = (
        f"set -u\n"
        f"T3_USER=t3\n"
        f"T3_HOME={home}\n"
        f"STATE={state}\n"
        f"T3_DB={db}\n"
        f"DB_BACKUP_MARKER={state}/db-backup.marker\n"
        f"LOGS={logs}\n"
        f"{restore_fn}\n"
        f"restore_db_backup\n"
    )
    subprocess.run([DASH, "-c", script], env={"PATH": f"{bin_dir}:/usr/bin:/bin", **(env or {})}, check=True)
    return state, db, logs, tmp_path / "chown.calls"


def make_sqlite(path: Path, value: str, *, wal: bool = False) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(path)
    try:
        if wal:
            con.execute("PRAGMA journal_mode=WAL")
        con.execute("CREATE TABLE IF NOT EXISTS items (v TEXT)")
        con.execute("DELETE FROM items")
        con.execute("INSERT INTO items VALUES (?)", (value,))
        con.commit()
    finally:
        con.close()


def test_restore_db_backup_does_nothing_when_no_marker_exists(tmp_path):
    db = tmp_path / "home" / ".t3" / "userdata" / "statev2.sqlite"
    make_sqlite(db, "live")
    wal = Path(f"{db}-wal")
    wal.write_bytes(b"live-wal")

    _, _, logs, chown_calls = run_restore_db_backup(tmp_path)

    assert wal.read_bytes() == b"live-wal"
    con = sqlite3.connect(db)
    assert con.execute("SELECT v FROM items").fetchall() == [("live",)]
    con.close()
    assert not (logs / "supervisor.log").exists()
    assert not chown_calls.exists()


def test_restore_db_backup_replaces_database_removes_sidecars_and_passes_integrity_check(tmp_path):
    home = tmp_path / "home"
    state = home / ".t3modal"
    db = home / ".t3" / "userdata" / "statev2.sqlite"
    state.mkdir(parents=True)
    make_sqlite(db, "torn-live")
    Path(f"{db}-wal").write_bytes(b"corrupt-stale-wal")
    Path(f"{db}-shm").write_bytes(b"corrupt-stale-shm")
    Path(f"{db}-journal").write_bytes(b"corrupt-stale-journal")

    backup = state / "statev2.backup.sqlite"
    make_sqlite(backup, "clean-backup")
    marker = state / "db-backup.marker"
    marker.write_text("statev2.backup.sqlite\n")

    _, _, logs, chown_calls = run_restore_db_backup(tmp_path)

    assert not marker.exists()
    assert not backup.exists()
    assert not Path(f"{db}-wal").exists()
    assert not Path(f"{db}-shm").exists()
    assert not Path(f"{db}-journal").exists()
    assert chown_calls.read_text().splitlines() == [f"t3:t3 {db}"]
    [line] = (logs / "supervisor.log").read_text().splitlines()
    assert line.endswith(" restored database from statev2.backup.sqlite")
    con = sqlite3.connect(db)
    try:
        assert con.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert con.execute("SELECT v FROM items").fetchall() == [("clean-backup",)]
    finally:
        con.close()


# §6.6: The daemon doesn't answer the timer's `/rollover` call
@pytest.mark.parametrize("flag", ["1", "0", ""])
def test_restore_db_backup_keeps_the_live_database_when_the_controller_marked_the_backup_stale(tmp_path, flag):
    # A controller takeover that couldn't remove the marker took its snapshot anyway (§9.6). The
    # backup may be a checkpoint's, up to 2 hours older than the live database.
    home = tmp_path / "home"
    state = home / ".t3modal"
    db = home / ".t3" / "userdata" / "statev2.sqlite"
    state.mkdir(parents=True)
    make_sqlite(db, "live", wal=True)
    make_sqlite(state / "statev2.backup.sqlite", "old-backup")
    marker = state / "db-backup.marker"
    marker.write_text("statev2.backup.sqlite\n")

    _, _, logs, _ = run_restore_db_backup(tmp_path, {"T3MODAL_DB_BACKUP_STALE": flag})

    assert not marker.exists()
    con = sqlite3.connect(db)
    try:
        got = con.execute("SELECT v FROM items").fetchall()
    finally:
        con.close()
    [line] = (logs / "supervisor.log").read_text().splitlines()
    if flag == "1":
        assert got == [("live",)]
        assert line.endswith(" ignoring the database backup, which the controller marked stale")
    else:
        assert got == [("old-backup",)]
        assert line.endswith(" restored database from statev2.backup.sqlite")


def test_restore_db_backup_runs_before_supervise_t3_in_init_sh():
    src = INIT_SH.read_text()

    clean_pos = src.index("\nclean_boot_state\n")
    restore_pos = src.index("\nrestore_db_backup\n")
    t3_pos = src.index("\nsupervise t3 ")
    assert clean_pos < restore_pos < t3_pos


@pytest.mark.parametrize(
    "case",
    [
        "empty_marker",
        "path_traversal",
        "dot",
        "dotdot",
        "dot_sqlite",
        "self_marker",
        "non_sqlite",
        "multiline",
        "blank_line_2_multiline",
        "trailing_blank_line",
        "symlink_marker",
        "symlink_target",
        "missing_backup",
        "empty_backup",
    ],
)
def test_restore_db_backup_ignores_invalid_or_missing_markers_without_touching_live_db(tmp_path, case):
    home = tmp_path / "home"
    state = home / ".t3modal"
    db = home / ".t3" / "userdata" / "statev2.sqlite"
    state.mkdir(parents=True)
    make_sqlite(db, "keep-me")
    wal = Path(f"{db}-wal")
    wal.write_bytes(b"keep-wal")
    marker = state / "db-backup.marker"

    if case == "empty_marker":
        marker.write_text("\n")
    elif case == "path_traversal":
        make_sqlite(home / "evil.sqlite", "evil")
        marker.write_text("../evil.sqlite\n")
    elif case == "dot":
        marker.write_text(".\n")
    elif case == "dotdot":
        marker.write_text("..\n")
    elif case == "dot_sqlite":
        make_sqlite(state / ".sqlite", "dot")
        marker.write_text(".sqlite\n")
    elif case == "self_marker":
        marker.write_text("db-backup.marker\n")
    elif case == "non_sqlite":
        (state / "config.json").write_text('{"t3Token":"secret"}\n')
        marker.write_text("config.json\n")
    elif case == "multiline":
        make_sqlite(state / "statev2.backup.sqlite", "backup")
        marker.write_text("statev2.backup.sqlite\nextra")
    elif case == "blank_line_2_multiline":
        make_sqlite(state / "statev2.backup.sqlite", "backup")
        marker.write_text("statev2.backup.sqlite\n\nextra\n")
    elif case == "trailing_blank_line":
        make_sqlite(state / "statev2.backup.sqlite", "backup")
        marker.write_text("statev2.backup.sqlite\n\n")
    elif case == "symlink_marker":
        make_sqlite(state / "statev2.backup.sqlite", "backup")
        real = state / "real.marker"
        real.write_text("statev2.backup.sqlite\n")
        marker.symlink_to(real)
    elif case == "symlink_target":
        real = tmp_path / "outside.sqlite"
        make_sqlite(real, "outside")
        (state / "statev2.backup.sqlite").symlink_to(real)
        marker.write_text("statev2.backup.sqlite\n")
    elif case == "missing_backup":
        marker.write_text("statev2.backup.sqlite\n")
    elif case == "empty_backup":
        (state / "statev2.backup.sqlite").write_bytes(b"")
        marker.write_text("statev2.backup.sqlite\n")

    _, _, logs, chown_calls = run_restore_db_backup(tmp_path)

    assert not marker.exists() and not marker.is_symlink()
    assert not chown_calls.exists()
    assert wal.read_bytes() == b"keep-wal"
    con = sqlite3.connect(db)
    assert con.execute("SELECT v FROM items").fetchall() == [("keep-me",)]
    con.close()
    [line] = (logs / "supervisor.log").read_text().splitlines()
    assert "ignoring " in line


def test_restore_db_backup_keeps_original_db_and_logs_when_move_fails(tmp_path):
    home = tmp_path / "home"
    state = home / ".t3modal"
    db = home / ".t3" / "userdata" / "statev2.sqlite"
    state.mkdir(parents=True)
    # Make destination path a non-empty directory so mv -f fails.
    db.mkdir(parents=True)
    (db / "blocker").write_text("x")
    wal = Path(f"{db}-wal")
    wal.write_bytes(b"keep-wal")
    backup = state / "statev2.backup.sqlite"
    make_sqlite(backup, "clean-backup")
    (state / "db-backup.marker").write_text("statev2.backup.sqlite\n")

    _, _, logs, chown_calls = run_restore_db_backup(tmp_path)

    assert wal.read_bytes() == b"keep-wal"
    assert backup.exists()
    assert not chown_calls.exists()
    [line] = (logs / "supervisor.log").read_text().splitlines()
    assert line.endswith(" database restore from statev2.backup.sqlite failed")


def test_restore_db_backup_creates_userdata_directory_when_missing(tmp_path):
    home = tmp_path / "home"
    state = home / ".t3modal"
    db = home / ".t3" / "userdata" / "statev2.sqlite"
    state.mkdir(parents=True)
    backup = state / "statev2.backup.sqlite"
    make_sqlite(backup, "from-empty-home")
    (state / "db-backup.marker").write_text("statev2.backup.sqlite\n")

    _, _, logs, chown_calls = run_restore_db_backup(tmp_path)

    assert db.exists()
    assert chown_calls.read_text().splitlines() == [
        f"t3:t3 {home / '.t3'} {db.parent}",
        f"t3:t3 {db}",
    ]
    con = sqlite3.connect(db)
    assert con.execute("SELECT v FROM items").fetchall() == [("from-empty-home",)]
    con.close()
    [line] = (logs / "supervisor.log").read_text().splitlines()
    assert line.endswith(" restored database from statev2.backup.sqlite")


def test_restore_db_backup_chowns_newly_created_userdata_even_when_move_fails(tmp_path):
    home = tmp_path / "home"
    state = home / ".t3modal"
    db = home / ".t3" / "userdata" / "statev2.sqlite"
    bin_dir = tmp_path / "bin"
    state.mkdir(parents=True)
    bin_dir.mkdir(parents=True)
    backup = state / "statev2.backup.sqlite"
    make_sqlite(backup, "from-empty-home")
    (state / "db-backup.marker").write_text("statev2.backup.sqlite\n")
    mv_stub = bin_dir / "mv"
    mv_stub.write_text(f"#!{DASH}\nexit 1\n")
    mv_stub.chmod(0o755)

    _, _, logs, chown_calls = run_restore_db_backup(tmp_path)

    assert chown_calls.read_text().splitlines() == [f"t3:t3 {home / '.t3'} {db.parent}"]
    [line] = (logs / "supervisor.log").read_text().splitlines()
    assert line.endswith(" database restore from statev2.backup.sqlite failed")
