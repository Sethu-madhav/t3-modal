"""init.sh's environment filter for T3 (implementation.md §7.2, §11.3), run under dash, Debian's /bin/sh."""

import re
import shutil
import subprocess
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
    setup = "\n".join(re.search(rf"^{v}=.*$", src, re.M).group(0) for v in ("T3_USER", "T3_HOME", "T3_KEEPS"))
    functions = "\n".join(re.search(rf"^{f}\(\) \{{\n.*?^\}}$", src, re.M | re.S).group(0) for f in ("keep_only", "run_as"))
    setpriv = tmp_path / "setpriv"
    setpriv.write_text(f"#!{DASH}\n" + 'while [ "${1#--}" != "$1" ]; do shift; done\nexec "$@"\n')
    setpriv.chmod(0o755)
    script = f"{setup}\n{functions}\nrun_as {how} env -0\n"
    env = {**env, "PATH": f"{tmp_path}:/usr/bin:/bin"}
    out = subprocess.run([DASH, "-c", script], env=env, capture_output=True, check=True).stdout.decode()
    got = dict(e.split("=", 1) for e in out.split("\0") if e)
    got.pop("PWD")  # the stand-in, a dash script, exports it. The real setpriv is a binary that doesn't.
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

    def gh_exit(self, code: int) -> None:
        """The stand-in gh records its HOME, its arguments, its GH_TOKEN and its T3MODAL_MACHINE_SECRET,
        prints a line to stdout and stderr, then exits with code."""
        gh = self.home / ".local" / "bin" / "gh"
        gh.write_text(
            f'#!{DASH}\nprintf "%s\\n" "$HOME" "$*" "${{GH_TOKEN-unset}}" "${{T3MODAL_MACHINE_SECRET-unset}}" >>{self.root}/gh.calls\n'
            f"echo gh out; echo gh err >&2\nexit {code}\n"
        )
        gh.chmod(0o755)

    def git_env(self) -> dict[str, str]:
        return {"PATH": f"{Path(GIT).parent}:/usr/bin:/bin", "HOME": str(self.home), "GIT_CONFIG_SYSTEM": str(self.system_config)}

    def boot(self, secret: dict[str, str]) -> str:
        """Runs the GitHub setup with the Secret's variables, then prints "after". Returns its stdout and
        stderr."""
        src = INIT_SH.read_text()
        values = "\n".join(re.search(rf"^{v}=.*$", src, re.M).group(0) for v in ("T3_USER", "T3_KEEPS", "GIT_PLACEHOLDER_NAME", "GIT_PLACEHOLDER_EMAIL"))
        functions = "\n".join(re.search(rf"^{f}\(\) \{{\n.*?^\}}$", src, re.M | re.S).group(0) for f in ("keep_only", "run_as", "set_up_github"))
        script = f"T3_HOME={self.home}\nLOGS={self.logs}\n{values}\n{functions}\nset -u\nset_up_github\necho after\n"
        env = {**self.git_env(), "PATH": f"{self.bin}:{Path(GIT).parent}:/usr/bin:/bin", **secret}
        done = subprocess.run([DASH, "-c", script], env=env, capture_output=True, text=True, check=True)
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


def test_gh_auth_setup_git_runs_as_t3_in_its_home_with_the_github_token_in_its_environment_only(machine):
    machine.boot({**SECRET, "T3MODAL_MACHINE_SECRET": "s"})

    assert (machine.root / "setpriv.calls").read_text().splitlines() == ["--reuid=t3 --regid=t3 --init-groups"]
    # One call. The token is in its environment, never its arguments, and the machine secret isn't.
    assert (machine.root / "gh.calls").read_text().splitlines() == [str(machine.home), "auth setup-git", "github_pat_x", "unset"]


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
