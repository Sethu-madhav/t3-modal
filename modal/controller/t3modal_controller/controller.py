"""What the controller does for each request, with Modal behind the Cloud interface (implementation.md §6, §9)."""

import functools
import re
import secrets
import sys
import threading
from dataclasses import replace
import traceback
from collections.abc import Callable, MutableMapping
from typing import Any, Protocol

from .machines import ROLLOVER_TAKEOVER_MS, WOULD_BOOT, BudgetExceeded, Busy, Endpoint, IllegalTransition, Image, LastSleep, Machine, NotDue, StaleSandbox, TooSoon, can_restore, can_sleep_in_memory, check_connectable, check_idle, checkpoint_failed, checkpoint_is_due, checkpointed, checkpointing, disk_saved, due_checkpointing, due_wake_undone, end_failed, ending, heartbeat, memory_sleep_failed, memory_slept, new_machine, reconnected, resized, restore_failed, rollover_is_due, sleep_failed, slept, start_failed, started, stopping, terminated, wake_after_undone, waking, without_dead_marks, work_is_due
from .signing import machine_secret
from .sizes import Resources, resources
from .store import StateStore, is_machine_id
from .usage import BILLING_READ_EVERY_MS, BILLING_READ_WAIT_S, DAY_MS, HOUR_MS, SANDBOX_LIMIT_MS, Usage, controller_usd, sandbox_usd_on, day_key, day_start, estimate, hour_start, kept_from, month_start, pruned

DEFAULT_BUDGET_USD = 20  # the monthly budget until the user sets one (§6.5)
MAX_BUDGET_USD = 100_000  # the largest monthly budget PUT /budget accepts
SANDBOX_TAG = "t3modal"  # the tag key on every sandbox, with the machine id as its value (§6.4)
SANDBOX_TIMEOUT_S = SANDBOX_LIMIT_MS // 1000
T3_PORT = 3773
DAEMON_PORT = 3774
SILENT_MS = 15 * 60_000  # the timer logs a running machine with no heartbeat for this long (§6.4)
ENDED_OP_KEPT_MS = 24 * 3600_000  # the timer removes an operation this long after it ended (§6.4)
STUCK_OP_MS = 20 * 60_000  # run_op stops at 15 minutes, so an operation still running after this lost its worker (§6.4)
BOOT_LIMIT_S = 60  # a wake whose daemon hasn't answered by then failed to boot (§6.6)
BACKUP_LIMIT_S = 120  # a checkpoint whose daemon hasn't answered POST /backup with 200 by then saves nothing (§9.7)
RESTORED_LIMIT_S = 30  # a memory restore whose daemon hasn't taken its new sandbox id by then failed (§4.4)
STATS_REACH_MS = 7 * DAY_MS  # the timer catches up on stats this far back at most (§6.4)
STATS_LATE_MS = 2 * HOUR_MS  # the timer reads stats again this far before the last run's end (§6.4)


# A release such as 0.1.10, or a prerelease such as 0.1.11-nightly.20261118.4. The version reaches a
# shell command in the image build, so nothing else gets through. [0-9], because \d also matches
# digits from other scripts.
_T3_VERSION = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z]+(\.[0-9A-Za-z]+)*)?")


class InvalidT3Version(ValueError):
    pass


class BootFailed(Exception):
    pass


class RestoreCleanupFailed(Exception):
    """A failed restore left its sandbox running because ending it failed, so a fresh boot can't safely run."""


class RestoreTagFailed(Exception):
    """Modal adopted an existing restored sandbox under the machine's name, then tag repair failed."""

    def __init__(self, message: str, *, sandbox_id: str):
        super().__init__(message)
        self.sandbox_id = sandbox_id


class TakenOver(Exception):
    """A newer operation holds the machine's mark, so an older one that fails must leave the machine alone."""


def _owns(mark: int | None, op: dict[str, Any]) -> bool:
    """Whether a sleep's or checkpoint's mark is this operation's. begin_sleep and begin_checkpoint
    stamp both with the same time. An operation recorded before startedAt existed owns any mark."""
    return op.get("startedAt") is None or mark == op["startedAt"]


class ConnectFailed(Exception):
    """Modal wouldn't make a connect token for a sandbox the machine still runs in."""


# The CLI takes a machine name as an argument (§8.2), so a name is one word. It has lowercase letters,
# digits and hyphens, and doesn't start with a hyphen. The pattern spells out [0-9a-z], because \w
# also matches letters from other scripts.
_NAME = re.compile(r"[0-9a-z][0-9a-z-]{0,39}")


def monthly_usd(doc: dict[str, Any]) -> float:
    """budget.json's monthly budget. A missing or null one is the default."""
    usd = doc.get("monthlyUsd")
    return DEFAULT_BUDGET_USD if usd is None else usd


def dollars(monthly_usd: Any) -> float:
    """monthly_usd as a float, or InvalidBudget unless it is a number from 0 to MAX_BUDGET_USD."""
    error = InvalidBudget(f"monthlyUsd must be a number of dollars from 0 to {MAX_BUDGET_USD}")
    if isinstance(monthly_usd, bool) or not isinstance(monthly_usd, (int, float)):
        raise error
    try:
        usd = float(monthly_usd)
    except OverflowError:
        raise error from None
    if not 0 <= usd <= MAX_BUDGET_USD:  # also false for NaN
        raise error
    return usd + 0.0  # -0.0 becomes 0.0


class InvalidBudget(ValueError):
    pass


class InvalidName(ValueError):
    pass


# A token is printable ASCII with no spaces. A token copied from a wrapped terminal line holds
# spaces, and Anthropic refuses it.
_TOKEN = (re.compile(r"[!-~]+"), "must be printable ASCII with no spaces or line breaks")
# init.sh writes the commit name and email to /etc/gitconfig at every boot (§12.2). Git drops < and >
# from an identity, and the 256-character cap keeps a pasted file out of the config. Git 2.39, the
# image's, strips spaces and . , : ; < > " \ ' from both ends of a name, and refuses to commit with a
# name it strips to nothing. gitNameIsValid in apps/service/src/accounts/index.ts mirrors this rule,
# so change both together.
_GIT_NAME = (
    re.compile(r"(?=.*[^\s.,:;\"\\'])[^\x00-\x1f\x7f-\x9f<>]{1,256}"),
    "must be 1 to 256 characters with no control characters, < or >, and not only spaces and . , : ; \" \\ '",
)
_GIT_EMAIL = (re.compile(r"[!-;=?-~]{1,256}"), "must be 1 to 256 printable ASCII characters with no spaces, < or >")

# The keys each credential kind holds, and the form of each value with the rule it states (§11.3,
# §12.2). A machine gets them as environment variables.
CREDENTIAL_KEYS = {
    "claude": {"CLAUDE_CODE_OAUTH_TOKEN": _TOKEN},
    "github": {"GH_TOKEN": _TOKEN, "GIT_USER_NAME": _GIT_NAME, "GIT_USER_EMAIL": _GIT_EMAIL},
}


class UnknownCredentialKind(KeyError):
    pass


class InvalidCredential(ValueError):
    """The message never repeats the values, since they are secrets."""


class MissingCredential(LookupError):
    """A credential Secret that a sandbox was to get no longer exists. A PUT /credentials deletes the
    Secret before it creates it again, and a DELETE removes it, so a wake can meet one gone (§11.3)."""


def check_name(name: str) -> None:
    if not _NAME.fullmatch(name):
        raise InvalidName(f"name {name!r} must be 1 to 40 lowercase letters, digits and hyphens, not starting with a hyphen")


def check_t3_version(t3_version: str) -> None:
    if not _T3_VERSION.fullmatch(t3_version):
        raise InvalidT3Version(f"t3Version {t3_version!r} is not a version number such as 0.1.10")


def credential_keys(kind: str) -> dict[str, tuple[re.Pattern[str], str]]:
    if kind not in CREDENTIAL_KEYS:
        raise UnknownCredentialKind(kind)
    return CREDENTIAL_KEYS[kind]


class Cloud(Protocol):
    """The Modal calls the controller makes. ModalCloud in app.py is the real one."""

    def create_sandbox(
        self, *, t3_version: str, image_id: str | None, args: dict[str, Any], env: dict[str, str], credentials: list[str]
    ) -> str:
        """Boots image_id, or the base image for t3_version if it is None. env reaches the sandbox in
        an ephemeral Secret, never in the image or a command line.
        credentials names the kinds whose Secrets the sandbox also gets. Raises MissingCredential
        if one of those Secrets no longer exists. If a sandbox named
        args["name"] is running, returns its id and creates nothing (§6.6)."""
        ...
    def connect(self, sandbox_id: str, port: int) -> Endpoint: ...
    def terminate(self, sandbox_id: str) -> None: ...
    def list_sandboxes(self) -> dict[str, str]:
        """The id of each running sandbox tagged for t3modal, with the machine id in its tag (§6.4)."""
        ...
    def wait_for_daemon(self, sandbox_id: str, daemon: Endpoint, machine_secret: str) -> bool:
        """Calls the daemon's GET /status through its connect URL until it answers 200. False if the
        sandbox exits first, or BOOT_LIMIT_S pass."""
        ...
    def restore(self, snapshot_id: str, *, args: dict[str, Any]) -> str:
        """Starts a sandbox from a memory snapshot under args["name"], with args["tags"], and returns
        its id. If a sandbox with that name is running, returns its id and restores nothing."""
        ...
    def tell_restored(self, sandbox_id: str, daemon: Endpoint, machine_secret: str, *, started_at: int) -> bool:
        """Calls the daemon's POST /restored with its new sandbox id and start time until it answers
        200. False if the sandbox exits first, or RESTORED_LIMIT_S pass."""
        ...
    def backup_db(self, sandbox_id: str, daemon: Endpoint, machine_secret: str) -> str:
        """Calls the daemon's POST /backup until it answers, so the disk holds a consistent copy of
        T3's database (§9.7). "backed_up" for a 200, "busy" for a 409, "too_old" for a 404, and
        "failed" if the sandbox exits first or BACKUP_LIMIT_S pass."""
        ...
    def rollover(self, sandbox_id: str, daemon: Endpoint, machine_secret: str) -> str:
        """Calls the daemon's POST /rollover once (§9.6). "started" for a 200, "busy" for a 409,
        "too_old" for a 404 and "failed" for any other answer. Raises if the daemon can't be reached."""
        ...
    def clear_db_backup(self, sandbox_id: str) -> None:
        """Removes the database backup marker from the running sandbox's disk, so a fresh boot from the
        next snapshot keeps the live database rather than an older backup (§9.6). Raises on failure."""
        ...
    def backup_done(self, sandbox_id: str, daemon: Endpoint, machine_secret: str) -> None:
        """Calls the daemon's POST /backup/done once, which ends the hold a backup took. Raises if
        the daemon doesn't answer 200."""
        ...
    def app_cost_by_day(self, *, since_ms: int, until_ms: int) -> dict[str, float]:
        """The controller app's billed dollars per whole UTC day from since_ms, a day start, to
        until_ms, from Modal's daily billing report. The day until_ms falls in is left out."""
        ...
    def snapshot(self, sandbox_id: str) -> str:
        """Saves the sandbox's whole disk as an image that never expires, and returns its id (§4.1)."""
        ...
    def memory_snapshot(self, sandbox_id: str) -> str:
        """Saves the sandbox's memory and disk, which ends the sandbox, and returns the snapshot's id
        (§4.4). A failed one may leave the sandbox running."""
        ...
    def delete_image(self, image_id: str) -> None: ...
    def put_credential(self, kind: str, values: dict[str, str]) -> None:
        """Creates or replaces the Secret t3modal-<kind> with exactly these values."""
        ...
    def credentials(self) -> dict[str, int]:
        """The kind of each credential Secret, with the time in ms it was set."""
        ...
    def delete_credential(self, kind: str) -> bool:
        """Deletes the Secret t3modal-<kind>. False if it didn't exist."""
        ...
    def costs(self, *, since_ms: int, until_ms: int) -> dict[str, float]:
        """Dollars per machine id, from Modal's stats grouped by the t3modal tag. since_ms and until_ms
        fall on UTC hour boundaries, at most 7 days apart (§6.4)."""
        ...


def sandbox_name(machine_id: str) -> str:
    return "m-" + machine_id.removeprefix("m_")


def sandbox_args(m: Machine, res: Resources) -> dict[str, Any]:
    """Sandbox.create arguments for a machine (§9.2). No encrypted_ports: machines are reached by connect tokens (ADR 0003)."""
    return {
        "name": sandbox_name(m.id),
        "tags": {SANDBOX_TAG: m.id},
        "runtime": "vm",  # ADR 0004, no fallback
        "cpu": res.cpu,
        "memory": res.memory_mib,
        "timeout": SANDBOX_TIMEOUT_S,
        "_experimental_enable_snapshot": True,
    }


def _is_stray(sandbox_id: str, m: Machine | None) -> bool:
    """A sandbox no state file names as current. A starting machine keeps every sandbox, since a
    create or wake records its sandbox only after the sandbox starts (§6.4)."""
    return m is None or (m.power != "starting" and m.sandbox_id != sandbox_id)


class Controller:
    def __init__(
        self,
        *,
        store: StateStore,
        ops: MutableMapping[str, dict[str, Any]],
        cloud: Cloud,
        clock_ms: Callable[[], int],
        hmac_key: str,
        controller_url: str,
        new_id: Callable[[str], str] = lambda prefix: f"{prefix}_{secrets.token_hex(6)}",
    ):
        self.store = store
        self.ops = ops
        self.cloud = cloud
        self.clock_ms = clock_ms
        self.hmac_key = hmac_key
        self.controller_url = controller_url
        self.new_id = new_id
        # The last billing report read: (its first day's start, when it was read, the bill per day or
        # None if the read failed). Kept in memory, so each API container reads it at most once an hour.
        # The last billing read: its first day's start, when it started, and its bill or None. One read
        # runs at a time, and _bill_reading is set while it does. _bill_lock guards both.
        self._app_bill: tuple[int, int, dict[str, float] | None] | None = None
        self._bill_reading = False
        self._bill_lock = threading.Lock()

    def machine_secret(self, machine_id: str) -> str:
        return machine_secret(self.hmac_key, machine_id)

    def sandbox_env(self, machine_id: str, *, started_at: int, db_backup_stale: bool = False, rerun_commands: bool = True) -> dict[str, str]:
        env = {
            "T3MODAL_MACHINE_ID": machine_id,
            "T3MODAL_MACHINE_SECRET": self.machine_secret(machine_id),
            "T3MODAL_CONTROLLER_URL": self.controller_url,
            # The daemon's rollover counts from it, so a daemon restart can't make the machine look younger (§9.6).
            "T3MODAL_STARTED_AT": str(started_at),
            # Whether the daemon reruns the commands recorded in T3's terminals at this boot (§4.4).
            "T3MODAL_RERUN_COMMANDS": "1" if rerun_commands else "0",
        }
        if db_backup_stale:
            env["T3MODAL_DB_BACKUP_STALE"] = "1"  # init.sh keeps the live database (§9.6)
        return env

    def begin_create(self, *, name: str, size: str, t3_version: str, force: bool = False) -> tuple[str, str]:
        """Records a new machine and an operation to start it. Raises InvalidName, UnknownSize,
        InvalidT3Version, or BudgetExceeded unless force is set, before writing anything."""
        check_name(name)
        resources(size)
        check_t3_version(t3_version)
        now_ms = self.clock_ms()
        if not force and (blocked := self._budget_block(now_ms=now_ms)):
            raise blocked
        op_id = self.new_id("op")
        m = new_machine(id=self.new_id("m"), name=name, size=size, t3_version=t3_version, start_op_id=op_id)
        # The operation goes in first, so the timer never finds a starting machine with no operation.
        self.ops[op_id] = {"id": op_id, "kind": "create", "machineId": m.id, "status": "running", "error": None, "startedAt": now_ms}
        try:
            self.store.put(m)
        except BaseException:
            self.ops.pop(op_id, None)
            raise
        return m.id, op_id

    def begin_wake(
        self,
        machine_id: str,
        *,
        due: bool = False,
        wake_after: bool = False,
        force: bool = False,
        budget_block: Callable[[], BudgetExceeded | None] | None = None,
    ) -> tuple[Machine, bool] | None:
        """Marks a stopped machine starting and records an operation to wake it. Returns the machine
        and whether this call started its operation, or None if the machine doesn't exist. A machine
        that is already starting names its create's or wake's operation in start_op_id, which the
        caller joins. A machine that is running has no operation. due marks a wake by the timer for
        due work, which raises TooSoon within 15 minutes of the last one. wake_after marks a wake
        triggered by a sleep request, which raises TooSoon within 10 minutes of the last one. A new
        wake raises BudgetExceeded once the month's spending reaches the budget, unless force is
        set. budget_block gives that refusal, or None, and the timer passes one that reads spending
        once per run."""
        now_ms = self.clock_ms()
        if budget_block is None:
            budget_block = lambda: self._budget_block(now_ms=now_ms)  # noqa: E731
        op_id = self.new_id("op")
        # The operation goes in first, so a startOpId never names an operation that doesn't exist.
        # A wake that joins another, or fails, removes it again.
        self.ops[op_id] = {"id": op_id, "kind": "wake", "machineId": machine_id, "status": "running", "error": None, "startedAt": now_ms}

        def wake(blocked: BudgetExceeded | None) -> Machine | None:
            return self.store.update(
                machine_id,
                lambda m: waking(
                    m, op_id=op_id, now_ms=now_ms, is_running=self._op_is_running, due=due, wake_after=wake_after, blocked=blocked
                ),
            )

        try:
            try:
                # Spending reads every machine and record, so it can't be read under the lease. The
                # first try finds out whether this wake would boot a sandbox, and only then is it read.
                m = wake(None if force else WOULD_BOOT)
            except BudgetExceeded:  # only WOULD_BOOT, since the first try has no spending to refuse with
                m = wake(budget_block())
        except BudgetExceeded:
            self.ops.pop(op_id, None)
            self._record_block(now_ms=now_ms)
            raise
        except BaseException:
            self.ops.pop(op_id, None)
            raise
        if m is None or m.start_op_id != op_id:
            self.ops.pop(op_id, None)
            return None if m is None else (m, False)
        return m, True

    def _op_is_running(self, op_id: str | None) -> bool:
        op = None if op_id is None else self.ops.get(op_id)
        return op is not None and op["status"] == "running"

    def tick(self, *, start: Callable[[str], None]) -> None:
        """The timer's run every minute (§6.4). start runs an operation, as run_op does."""
        now_ms = self.clock_ms()
        # Before Cleanup, so it ends a failed start's sandbox in this same run. An operation recorded
        # before operations had a start time counts as stuck, since nothing else can end it.
        for op_id, op in list(self.ops.items()):
            if op["status"] != "running" and now_ms - op.get("endedAt", 0) > ENDED_OP_KEPT_MS:
                # Reading an entry may keep it from expiring, so the scan would otherwise grow forever.
                self.ops.pop(op_id, None)
            elif op["status"] == "running" and now_ms - op.get("startedAt", 0) > STUCK_OP_MS:
                try:
                    self.fail(op_id, f"the operation ran for more than {STUCK_OP_MS // 60_000} minutes")
                except Exception:
                    traceback.print_exc()
        machine_ids = self.store.ids()
        for machine_id in machine_ids:
            try:
                self._stop_if_start_ended(machine_id, now_ms=now_ms)
                self._log_if_silent(machine_id, now_ms=now_ms)
            except Exception:
                # One machine's failure, such as a held lease, must not stop the rest.
                traceback.print_exc()
        # Cleanup runs before due wakes. A wake adopts a running sandbox with the machine's name, so
        # it would otherwise boot on a sandbox a failed sleep or a failed start left running.
        for sandbox_id, machine_id in self.cloud.list_sandboxes().items():
            try:
                self._end_if_stray(sandbox_id, machine_id)
            except Exception:
                # The next run tries again, and the 24-hour limit ends it in any case.
                traceback.print_exc()
        # Before due wakes, so a due wake checks the budget against the newest stats (§6.5).
        try:
            self.record_costs(now_ms=now_ms)
        except Exception:
            # The next run tries again, since statsUntil moves only once every write is done.
            traceback.print_exc()
        # Read only for a due wake that would boot a sandbox, and once however many there are.
        budget_block = functools.cache(lambda: self._budget_block(now_ms=now_ms))
        for machine_id in machine_ids:
            try:
                self._wake_if_due(machine_id, now_ms=now_ms, start=start, budget_block=budget_block)
            except Exception:
                traceback.print_exc()
        for machine_id in machine_ids:
            try:
                self._roll_over_if_due(machine_id, now_ms=now_ms, start=start)
            except Exception:
                traceback.print_exc()
        for machine_id in machine_ids:
            try:
                self._checkpoint_if_due(machine_id, now_ms=now_ms, start=start)
            except Exception:
                traceback.print_exc()

    def record_costs(self, *, now_ms: int) -> None:
        """Reads the per-tag stats and puts each machine's cost for each UTC day in its costByDay
        (§6.4 item 6)."""
        hour = hour_start(now_ms)
        stats_until = (self.store.get_doc("usage") or {}).get("statsUntil")
        if stats_until is not None and stats_until >= hour:
            return
        # Each run reads whole UTC days again from midnight and replaces their totals, so stats that
        # arrive late still land. It starts STATS_LATE_MS before the last run's end, so a late hour
        # before midnight lands too. A run that fails for any machine leaves statsUntil behind, so the
        # next run reads those days again.
        start = hour - STATS_REACH_MS if stats_until is None else max(stats_until - STATS_LATE_MS, hour - STATS_REACH_MS)
        found: dict[str, dict[str, float]] = {}
        day = day_start(start)
        while day < hour:
            for machine_id, usd in self.cloud.costs(since_ms=day, until_ms=min(day + DAY_MS, hour)).items():
                found.setdefault(machine_id, {})[day_key(day)] = usd
            day += DAY_MS
        for machine_id in [m for m in found if not is_machine_id(m)]:
            # Only the controller tags sandboxes in this app, but the id names a file.
            print(f"skipped the stats of a sandbox tagged {machine_id!r}, which is not a machine id", flush=True)
            del found[machine_id]
        keep_from_ms = kept_from(now_ms)

        def change(u: Usage) -> Usage | None:
            days = found.get(u.id)
            if days is not None:
                # A day's total only grows, and so does a machine's stats end. Keeping the larger of
                # each lets a run that read older stats write after a later run without undoing it.
                cost_by_day = {**u.cost_by_day, **{d: max(usd, u.cost_by_day.get(d, usd)) for d, usd in days.items()}}
                u = replace(u, cost_by_day=cost_by_day, stats_until=max(hour, u.stats_until or hour))
            return pruned(u, keep_from_ms=keep_from_ms)

        # Every machine and record is pruned too. One read of them all finds which need a write.
        failed = False
        for machine_id in sorted({u.id for u in self.store.usages() if change(u) != u} | set(found)):
            try:
                # Only stats may make a record, for a tag no machine or record holds.
                self.store.update_usage(machine_id, change, new_record_at=now_ms if machine_id in found else None)
            except Exception:
                # One machine's failure, such as a held lease, must not stop the rest.
                traceback.print_exc()
                failed = True
        # usage.json has no lease. A run that read older stats keeps a later run's statsUntil, unless
        # the later one writes between this read and this write. Then the next run only reads some
        # days again, since each machine's estimate counts from its own stats end.
        if not failed and (self.store.get_doc("usage") or {}).get("statsUntil", hour - 1) < hour:
            self.store.put_doc("usage", {"statsUntil": hour})

    def usage(self, *, since_ms: int | None = None) -> dict[str, Any]:
        """Dollars per machine from costByDay for the UTC days from since_ms, plus an estimate for the
        awake time the stats don't cover yet (§6.3, §6.5). since_ms defaults to the start of the UTC
        month. A machine deleted before since_ms appears only if it cost something since."""
        now_ms = self.clock_ms()
        if since_ms is None:
            since_ms = month_start(now_ms)
        stats_until = (self.store.get_doc("usage") or {}).get("statsUntil")
        machines = self._spending(since_ms=since_ms, now_ms=now_ms)
        total = sum(m["reportedUsd"] + m["estimatedUsd"] for m in machines)
        own = self._controller_usd(since_ms=since_ms, now_ms=now_ms)
        return {"statsUntil": stats_until, "machines": machines, "totalUsd": total, "controllerUsd": own}

    def _controller_usd(self, *, since_ms: int, now_ms: int) -> float | None:
        """The controller's own cost from since_ms's UTC day, or None when Modal's billing report
        can't be read in BILLING_READ_WAIT_S. A failed or slow read never fails GET /usage (§6.5)."""
        first = day_start(since_ms)
        with self._bill_lock:
            bill = self._app_bill
            stale = bill is None or bill[0] != first or now_ms - bill[1] >= BILLING_READ_EVERY_MS
            # Single flight: the request that finds the bill stale claims the read before it starts it.
            # Others use the bill they find, so a hanging report holds at most one thread.
            done = None
            if stale and not self._bill_reading:
                self._bill_reading = True
                done = threading.Event()
        if done is not None:
            threading.Thread(target=self._read_bill, args=(first, now_ms, done), daemon=True).start()
            done.wait(BILLING_READ_WAIT_S)  # a late result still fills the cache
            with self._bill_lock:
                bill = self._app_bill
        if bill is None or bill[0] != first or not bill[2]:  # Modal bills a day only after it ends
            return None
        return controller_usd(bill[2], self.store.usages())

    def _read_bill(self, first: int, now_ms: int, done: threading.Event) -> None:
        bill = None
        try:
            bill = self.cloud.app_cost_by_day(since_ms=first, until_ms=now_ms)
            sandboxes = sandbox_usd_on(bill, self.store.usages())
            print(f"Billing read: the controller app billed ${sum(bill.values()):.2f}, less ${sandboxes:.2f} for its sandboxes", file=sys.stderr)
        except Exception as e:
            # Only the type: a Modal message or traceback can name object ids.
            print(f"Billing read failed: {type(e).__name__}", file=sys.stderr)
        finally:
            with self._bill_lock:
                self._app_bill = (first, now_ms, bill)
                self._bill_reading = False
            done.set()

    def _spending(self, *, since_ms: int, now_ms: int) -> list[dict[str, Any]]:
        """Each machine's and record's dollars from since_ms, from one read of them all."""
        first = day_key(since_ms)
        machines = []
        for u in self.store.usages():
            days = {d: usd for d, usd in sorted(u.cost_by_day.items()) if d >= first}
            reported = sum(days.values())
            estimated = estimate(u, since_ms=since_ms, now_ms=now_ms)
            if u.deleted_at is not None and u.deleted_at < since_ms and not reported + estimated:
                continue
            machines.append(
                {"id": u.id, "name": u.name, "deleted": u.deleted_at is not None, "costByDay": days, "reportedUsd": reported, "estimatedUsd": estimated}
            )
        return machines

    def budget(self) -> dict[str, Any]:
        """The monthly budget, the UTC month's spending, and the time of the month's first refused
        wake, or None (§6.5)."""
        now_ms = self.clock_ms()
        doc = self.store.get_doc("budget") or {}
        blocked_at = doc.get("blockedAt")
        return {
            "monthlyUsd": monthly_usd(doc),
            "spentUsd": self._month_spent(now_ms=now_ms),
            "blockedAt": blocked_at if blocked_at is not None and blocked_at >= month_start(now_ms) else None,
        }

    def set_budget(self, monthly_usd: Any) -> dict[str, Any]:
        """Sets the monthly budget and clears the month's blockedAt, so the next refused wake is
        recorded. Raises InvalidBudget unless monthly_usd is a number of dollars from 0 to
        MAX_BUDGET_USD."""
        usd = dollars(monthly_usd)
        self.store.update_doc("budget", lambda doc: {**{k: v for k, v in doc.items() if k != "blockedAt"}, "monthlyUsd": usd})
        return self.budget()

    def _month_spent(self, *, now_ms: int) -> float:
        return sum(m["reportedUsd"] + m["estimatedUsd"] for m in self._spending(since_ms=month_start(now_ms), now_ms=now_ms))

    def _budget_block(self, *, now_ms: int) -> BudgetExceeded | None:
        """The refusal for a new wake or create, or None while the month's spending is under the budget."""
        monthly = monthly_usd(self.store.get_doc("budget") or {})
        spent = self._month_spent(now_ms=now_ms)
        return BudgetExceeded(spent_usd=spent, monthly_usd=monthly) if spent >= monthly else None

    def _record_block(self, *, now_ms: int) -> None:
        """Records the month's first refused wake, which the laptop can't see otherwise when the
        timer's due wake is the one refused."""

        def blocked_this_month(doc: dict) -> bool:
            return (doc.get("blockedAt") or 0) >= month_start(now_ms)

        try:
            # Read first, so a refusal after the first one this month doesn't wait for the lease.
            if not blocked_this_month(self.store.get_doc("budget") or {}):
                self.store.update_doc("budget", lambda doc: doc if blocked_this_month(doc) else {**doc, "blockedAt": now_ms})
        except Exception:
            # The refusal still stands. The next refused wake records it.
            traceback.print_exc()

    def _end_if_stray(self, sandbox_id: str, machine_id: str) -> None:
        m = self.store.get(machine_id)
        if not _is_stray(sandbox_id, m):
            return
        if m is None or m.power == "running":
            # No wake can adopt it. Machine ids are never reused, and a running machine's own sandbox
            # holds the name. Ending a sandbox can take many seconds, which the machine's writers
            # would otherwise wait out.
            self.cloud.terminate(sandbox_id)
            return
        # A wake adopts a running sandbox with the machine's name, and marks the machine starting
        # under the lease first. Ending the sandbox under the lease, once it is still stray, makes
        # that wake wait and then boot a fresh sandbox.
        with self.store.holding(machine_id) as m:
            if _is_stray(sandbox_id, m):
                self.cloud.terminate(sandbox_id)

    def _stop_if_start_ended(self, machine_id: str, *, now_ms: int) -> None:
        """Stops a starting machine whose create or wake has ended, or is gone from the Dict. A run that
        failed to start it but couldn't write the state leaves this, and only a stopped machine can wake."""
        m = self.machine(machine_id)
        if m is None or m.power != "starting" or self._op_is_running(m.start_op_id):
            return

        def stop(current: Machine) -> Machine:
            op = None if current.start_op_id is None else self.ops.get(current.start_op_id)
            if current.power != "starting" or (op is not None and op["status"] == "running"):
                return current
            error = (op or {}).get("error") or "its operation ended without starting it"
            return start_failed(current, error=error, now_ms=now_ms)

        self.store.update(machine_id, stop)

    def _log_if_silent(self, machine_id: str, *, now_ms: int) -> None:
        """Logs a running machine whose daemon has sent no heartbeat for 15 minutes. Its sandbox keeps
        running, since the daemon may be stuck while an agent works, and the 24-hour limit bounds
        its cost (§6.4)."""
        m = self.machine(machine_id)
        if m is None or m.power != "running":
            return
        silent_ms = now_ms - max(m.last_heartbeat_at, m.started_at)
        if silent_ms > SILENT_MS:
            print(f"machine {machine_id} has sent no heartbeat for {silent_ms // 60_000} minutes", flush=True)

    def _wake_if_due(self, machine_id: str, *, now_ms: int, start: Callable[[str], None], budget_block: Callable[[], BudgetExceeded | None]) -> None:
        m = self.machine(machine_id)
        if m is None or not work_is_due(m, now_ms=now_ms):
            return
        try:
            begun = self.begin_wake(machine_id, due=True, budget_block=budget_block)
        except (TooSoon, NotDue):
            return
        except BudgetExceeded as e:
            # The machine stays asleep, and the first tick after the budget is raised wakes it.
            print(f"the due wake of machine {machine_id} was refused: {e}", flush=True)
            return
        # Defensive. A due wake under the lease raises NotDue for a machine that isn't stopped, so it never joins today.
        if begun is None or not begun[1]:
            return
        op_id, logged_at = begun[0].start_op_id, begun[0].wake_log[0]
        try:
            start(op_id)
        except Exception as e:
            # As in the API: an operation that can't start fails, which leaves the machine stopped.
            # It booted nothing, so the next tick may try again.
            self.fail(op_id, f"{type(e).__name__}: {e}")
            self.store.update(machine_id, lambda current: due_wake_undone(current, at=logged_at))
            raise

    def _checkpoint_if_due(self, machine_id: str, *, now_ms: int, start: Callable[[str], None]) -> None:
        """Checkpoints a machine busy for more than 2 hours since its last snapshot (§9.7)."""
        m = self.machine(machine_id)
        if m is None or not checkpoint_is_due(m, now_ms=now_ms):
            return
        try:
            op_id = self.begin_checkpoint(machine_id, due=True)
        except NotDue:
            return
        if op_id is None:
            return
        try:
            start(op_id)
        except Exception as e:
            self.fail(op_id, f"{type(e).__name__}: {e}")
            raise

    def _roll_over_if_due(self, machine_id: str, *, now_ms: int, start: Callable[[str], None]) -> None:
        """Asks the daemon of a sandbox 23 hours 45 minutes old to roll over, in case it missed its own
        rollover. From 23 hours 50 minutes, a machine still running can't count on its daemon, so the
        controller sleeps it to disk itself and wakes it (§9.6)."""
        m = self.machine(machine_id)
        if m is None or m.sandbox_id is None or m.endpoints is None or not rollover_is_due(m, now_ms=now_ms):
            return
        try:
            answer = self.cloud.rollover(m.sandbox_id, m.endpoints["daemon"], self.machine_secret(m.id))
        except Exception as e:
            # The message may hold a connect URL, so only the type is logged.
            answer = f"unreachable, {type(e).__name__}"
        if now_ms - m.started_at < ROLLOVER_TAKEOVER_MS:
            if answer != "started":
                print(f"machine {machine_id}: the daemon's rollover answered {answer}", flush=True)
            return
        # A machine still running this late may have a daemon that answers 200 but can't finish, as
        # with a full disk. The sleep's lease keeps the takeover from racing a sleep already begun.
        # The snapshot has no database backup. SQLite's WAL survives it as it survives a power cut.
        print(f"machine {machine_id}: the controller rolls it over, since the daemon's rollover answered {answer}", flush=True)
        try:
            begun = self.begin_sleep_op(machine_id, sandbox_id=m.sandbox_id, mode="disk", wake_after=True, takeover=True)
        except (Busy, StaleSandbox):
            return  # another operation took the machine since the timer read it
        if begun is None or not begun[1]:
            return
        try:
            start(begun[0])
        except Exception as e:
            self.fail(begun[0], f"{type(e).__name__}: {e}")
            raise

    def _clear_db_backup(self, op_id: str, m: Machine) -> bool:
        """Removes the sandbox's database backup marker, trying twice. False if it may still be there."""
        for _ in range(2):
            try:
                self.cloud.clear_db_backup(m.sandbox_id)
                return True
            except Exception as e:
                print(f"machine {m.id}: sleep {op_id}: removing the database backup marker raised {type(e).__name__}", flush=True)
        return False

    def begin_sleep_op(
        self,
        machine_id: str,
        *,
        sandbox_id: str,
        mode: str = "disk",
        sequence: int | None = None,
        acked: bool = False,
        wake_after: bool = False,
        takeover: bool = False,
    ) -> tuple[str, bool] | None:
        """Marks the machine stopping and records an operation to sleep it, returning (op_id, True).
        If the machine is already stopping for the same sandbox and non-null sequence with a running
        sleep operation, joins that operation and returns (existing_op_id, False). None if the
        machine doesn't exist. Raises StaleSandbox unless sandbox_id is its current sandbox."""
        now_ms = self.clock_ms()
        op_id = self.new_id("op")
        self.ops[op_id] = {
            "id": op_id,
            "kind": "sleep",
            "machineId": machine_id,
            "status": "running",
            "error": None,
            "startedAt": now_ms,
            "requestedMode": mode,
            "sequence": sequence,
            "acked": acked,
            "wakeAfter": wake_after,
            "takeover": takeover,  # the controller's own rollover, with no daemon to quiesce (§9.6)
        }
        try:
            m = self.store.update(
                machine_id,
                lambda current: stopping(
                    current,
                    sandbox_id=sandbox_id,
                    now_ms=now_ms,
                    op_id=op_id,
                    sequence=sequence,
                    is_running=self._op_is_running,
                    takeover=takeover,
                ),
            )
        except BaseException:
            self.ops.pop(op_id, None)
            raise
        if m is None:
            self.ops.pop(op_id, None)
            return None
        if m.sleep_op_id != op_id:
            self.ops.pop(op_id, None)
            assert m.sleep_op_id is not None
            return m.sleep_op_id, False
        return op_id, True

    def begin_sleep(
        self,
        machine_id: str,
        *,
        sandbox_id: str,
        mode: str = "disk",
        sequence: int | None = None,
        acked: bool = False,
        wake_after: bool = False,
    ) -> str | None:
        begun = self.begin_sleep_op(
            machine_id,
            sandbox_id=sandbox_id,
            mode=mode,
            sequence=sequence,
            acked=acked,
            wake_after=wake_after,
        )
        return None if begun is None else begun[0]

    def begin_checkpoint(self, machine_id: str, *, due: bool = False) -> str | None:
        """Marks the machine checkpointing and records an operation to save its disk. None if the
        machine doesn't exist. Raises Busy. A due checkpoint, from the timer, raises NotDue unless
        the machine still needs one under the lease."""
        now_ms = self.clock_ms()
        mark = due_checkpointing if due else checkpointing
        if self.store.update(machine_id, lambda m: mark(m, now_ms=now_ms)) is None:
            return None
        op_id = self.new_id("op")
        self.ops[op_id] = {"id": op_id, "kind": "checkpoint", "machineId": machine_id, "status": "running", "error": None, "startedAt": now_ms}
        return op_id

    def perform(self, op_id: str, *, start: Callable[[str], None] | None = None) -> None:
        kind = self.ops[op_id]["kind"]
        if kind == "sleep":
            self._sleep(op_id, start=start or self.perform)
        elif kind == "checkpoint":
            self._checkpoint(op_id)
        else:
            self._start(op_id)

    def _last_sleep(self, op: dict[str, Any]) -> LastSleep | None:
        seq = op.get("sequence")
        return None if seq is None else LastSleep(sequence=seq, acked=bool(op.get("acked", False)))

    def _wake_after(self, machine_id: str, *, start: Callable[[str], None]) -> dict[str, Any]:
        """Starts a wake after a sleep with wakeAfter set, obeying the 10-minute rate limit and the
        monthly budget (§6.5, §15.2). Never fails the sleep itself."""
        try:
            begun = self.begin_wake(machine_id, wake_after=True)
        except TooSoon as e:
            print(f"wakeAfter for machine {machine_id} refused: {e}", flush=True)
            return {"wakeOpId": None, "wakeSkipped": "too_soon"}
        except BudgetExceeded as e:
            print(f"wakeAfter for machine {machine_id} refused: {e}", flush=True)
            return {"wakeOpId": None, "wakeSkipped": "budget_exceeded"}
        except Exception:
            traceback.print_exc()
            return {"wakeOpId": None, "wakeSkipped": "wake_failed"}
        if begun is None:
            return {"wakeOpId": None, "wakeSkipped": "not_found"}
        woken, started_new = begun
        if not started_new:
            return {"wakeOpId": woken.start_op_id}
        wake_op_id, logged_at = woken.start_op_id, woken.wake_after_log[0]
        assert wake_op_id is not None
        try:
            start(wake_op_id)
        except Exception as e:
            traceback.print_exc()
            self.fail(wake_op_id, f"{type(e).__name__}: {e}")
            try:
                self.store.update(machine_id, lambda current: wake_after_undone(current, at=logged_at))
            except Exception:
                traceback.print_exc()
            return {"wakeOpId": None, "wakeSkipped": "start_failed"}
        return {"wakeOpId": wake_op_id}

    def _sleep(self, op_id: str, *, start: Callable[[str], None]) -> None:
        """Saves the disk, records the image, then ends the sandbox (§9.3)."""
        op = self.ops[op_id]
        m = self.store.get(op["machineId"])
        if m is None or m.power != "stopping" or m.sandbox_id is None:
            # Modal ran this call again after an earlier run finished.
            self._report_sleep_end(op_id, m)
            return
        if not _owns(m.stopping_since, op):
            self._end_op(op_id, "failed", error="another operation took over")
            return
        if m.disk_saved:
            # An earlier run of this memory sleep already recorded the disk image.
            self._sleep_in_memory(op_id, m, start=start)
            return
        backup_stale = False
        if op.get("takeover"):
            # A checkpoint's older backup would replace the live database at the next fresh boot. If
            # the marker stays, the image says so, and a fresh boot from it ignores the backup.
            backup_stale = not self._clear_db_backup(op_id, m)
        try:
            image = Image(self.cloud.snapshot(m.sandbox_id), "sleep", self.clock_ms(), db_backup_stale=backup_stale)
        except Exception as e:
            # Nothing was saved, so the sandbox keeps running (§6.6).
            self._fail_sleep(op_id, f"{type(e).__name__}: {e}")
            return
        memory = op.get("requestedMode") == "memory"
        last_sleep = self._last_sleep(op)
        before: Machine | None = None

        def sleep(current: Machine) -> Machine:
            nonlocal before
            before = current
            if current.power == "stopping" and not _owns(current.stopping_since, op):
                raise TakenOver(op_id)
            if memory and can_sleep_in_memory(current, now_ms=image.taken_at):
                return disk_saved(current, image=image)
            return slept(current, image=image, now_ms=image.taken_at, last_sleep=last_sleep)

        try:
            after = self.store.update(m.id, sleep)
            if after is None:
                raise RuntimeError(f"machine {m.id} no longer exists")
        except TakenOver:
            self._delete_image(image.id)
            self._end_op(op_id, "failed", error="another operation took over")
            return
        except IllegalTransition:
            # Another run of this sleep finished first and recorded its own image.
            self._delete_image(image.id)
            self._report_sleep_end(op_id, self.store.get(m.id))
            return
        except Exception as e:
            # Without the state, a wake can't find the image, so the sandbox keeps running. Nothing
            # else records the image, so its storage leaks (§6.6).
            traceback.print_exc()
            print(f"sleep {op_id}: image {image.id} is not in machine {m.id}'s state")
            self._fail_sleep(op_id, f"{type(e).__name__}: {e}", imageId=image.id)
            return
        assert before is not None
        for old in [image, *before.images]:
            if old not in after.images:
                self._delete_image(old.id)
        if after.power == "stopping":
            self._sleep_in_memory(op_id, after, start=start)
            return
        # The machine is stopped and names no sandbox, so if this fails, Cleanup ends it (§6.4).
        ended = self._end_unless_current(m.sandbox_id, None)
        extra: dict[str, Any] = {}
        if op.get("wakeAfter"):
            extra = self._wake_after(m.id, start=start) if ended else {"wakeOpId": None, "wakeSkipped": "terminate_failed"}
        self._end_op(op_id, "done", mode="disk", **extra)

    def _sleep_in_memory(self, op_id: str, m: Machine, *, start: Callable[[str], None]) -> None:
        """Takes the memory snapshot, which ends the sandbox, once the disk image is recorded (§4.4).
        If it fails, the sleep ends as a disk sleep, so the next wake is a fresh boot."""
        assert m.sandbox_id is not None
        op = self.ops[op_id]
        last_sleep = self._last_sleep(op)
        try:
            snapshot_id = self.cloud.memory_snapshot(m.sandbox_id)
        except Exception:
            traceback.print_exc()
            if self._commit_memory_sleep(op_id, m, lambda current: memory_sleep_failed(current, now_ms=self.clock_ms(), last_sleep=last_sleep)):
                # The machine is stopped and names no sandbox, so if this fails, Cleanup ends it (§6.4).
                ended = self._end_unless_current(m.sandbox_id, self._read_or_none(m.id))
                extra: dict[str, Any] = {}
                if op.get("wakeAfter"):
                    extra = self._wake_after(m.id, start=start) if ended else {"wakeOpId": None, "wakeSkipped": "terminate_failed"}
                self._end_op(op_id, "done", mode="disk", **extra)
            return
        if self._commit_memory_sleep(
            op_id,
            m,
            lambda current: memory_slept(current, snapshot_id=snapshot_id, now_ms=self.clock_ms(), last_sleep=last_sleep),
            memorySnapshotId=snapshot_id,
        ):
            extra = self._wake_after(m.id, start=start) if op.get("wakeAfter") else {}
            self._end_op(op_id, "done", mode="memory", **extra)

    def _commit_memory_sleep(self, op_id: str, m: Machine, change: Callable[[Machine], Machine], **result: Any) -> bool:
        op = self.ops[op_id]

        def finish(current: Machine) -> Machine:
            if current.power == "stopping" and not _owns(current.stopping_since, op):
                raise TakenOver(op_id)
            return change(current)

        try:
            after = self.store.update(m.id, finish)
            if after is None:
                raise RuntimeError(f"machine {m.id} no longer exists")
        except TakenOver:
            self._end_op(op_id, "failed", error="another operation took over", **result)
            return False
        except Exception as e:
            # The machine keeps its stopping mark until it expires (§6.6). The operation fails rather
            # than return the machine to running, since its sandbox may have ended.
            traceback.print_exc()
            self._end_op(op_id, "failed", error=f"{type(e).__name__}: {e}", **result)
            return False
        return True

    def _checkpoint(self, op_id: str) -> None:
        """Saves the disk and records the image. The sandbox keeps running (§9.7)."""
        op = self.ops[op_id]
        m = self.store.get(op["machineId"])
        if m is None or m.checkpointing_since is None or m.sandbox_id is None:
            # Modal ran this call again after an earlier run ended, which recorded how it ended.
            self._end_op(op_id, "failed", error="no checkpoint in progress")
            return
        # A fresh boot from the image restores this copy, since T3 keeps writing its database (§9.7).
        # A running machine always has endpoints, and a missing one raises here like a failed call.
        try:
            backup = self.cloud.backup_db(m.sandbox_id, m.endpoints["daemon"], self.machine_secret(m.id))
        except Exception as e:
            backup = "failed"
            # The message may hold a connect URL, so only the type is logged.
            print(f"checkpoint {op_id}: the backup call raised {type(e).__name__}", flush=True)
        if backup == "busy":
            # A sleep is under way. Ending now clears the mark, so the sleep can finish.
            self._fail_checkpoint(op_id, "the daemon is busy with a sleep")
            return
        if backup == "too_old":
            self._fail_checkpoint(op_id, "the daemon is too old to back up its database (#59)")
            return
        # The daemon refuses drains from the backup until the controller releases it, so the image
        # holds the backup and the sandbox doesn't end mid-snapshot. A failed call may have taken the hold too.
        try:
            if backup != "backed_up":
                self._fail_checkpoint(op_id, "the daemon wrote no database backup")
                return
            self._snapshot_checkpoint(op_id, m)
        finally:
            try:
                self.cloud.backup_done(m.sandbox_id, m.endpoints["daemon"], self.machine_secret(m.id))
            except Exception as e:
                # The daemon drops the hold by itself after 10 minutes.
                print(f"checkpoint {op_id}: releasing the daemon's hold raised {type(e).__name__}", flush=True)

    def _snapshot_checkpoint(self, op_id: str, m: Machine) -> None:
        """Saves the disk, records the image and ends the checkpoint."""
        try:
            image = Image(self.cloud.snapshot(m.sandbox_id), "checkpoint", self.clock_ms())
        except Exception as e:
            self._fail_checkpoint(op_id, f"{type(e).__name__}: {e}")
            return
        before: Machine | None = None

        def checkpoint(current: Machine) -> Machine:
            nonlocal before
            before = current
            return checkpointed(current, image=image)

        try:
            after = self.store.update(m.id, checkpoint)
            if after is None:
                raise RuntimeError(f"machine {m.id} no longer exists")
        except IllegalTransition:
            # Another run of this checkpoint ended first and recorded how it ended.
            self._delete_image(image.id)
            self._end_op(op_id, "failed", error="no checkpoint in progress")
            return
        except Exception as e:
            # Nothing else records the image, so its storage leaks (§6.6).
            traceback.print_exc()
            print(f"checkpoint {op_id}: image {image.id} is not in machine {m.id}'s state")
            self._fail_checkpoint(op_id, f"{type(e).__name__}: {e}", imageId=image.id)
            return
        assert before is not None
        for old in before.images:
            if old not in after.images:
                self._delete_image(old.id)
        self._end_op(op_id, "done")

    def _end_op(self, op_id: str, status: str, **result: Any) -> None:
        """Records how an operation ended, unless it already has. Modal can run an operation again
        after it ended, and that run must not rewrite the first run's result."""
        op = self.ops[op_id]
        if op["status"] == "running":
            self.ops[op_id] = {**op, "status": status, "endedAt": self.clock_ms(), **result}

    def _delete_image(self, image_id: str) -> None:
        """Deletes an image the state no longer names. A failure only leaks its storage."""
        try:
            self.cloud.delete_image(image_id)
        except Exception:
            traceback.print_exc()

    def _start(self, op_id: str) -> None:
        """Starts a sandbox for a create or a wake, from the newest image or, with none, the base image.
        On Modal this runs in its own function call, past the web timeout.

        Modal can run the call again after a worker is lost, so a machine that is no longer starting
        means an earlier run finished, and this one only reports how it ended.
        """
        op = self.ops[op_id]
        m = self.store.get(op["machineId"])
        if m is None or m.power != "starting":
            self._report_end(op_id, m)
            return
        sandbox_id = None
        # The sandbox's start, which every rollover check reads (§9.6). The operation began before
        # Modal started any sandbox for it, even one an earlier run of it started, so the machine
        # never looks younger than it is.
        started_at = op.get("startedAt") or self.clock_ms()
        try:
            target_size = m.pending_size or m.size
            res = resources(target_size)
            listed = self.cloud.credentials()
            credentials = sorted(listed)
            # Newest first. A wake never falls back to the base image, which would hide that the
            # machine's files are missing (§6.6).
            candidates: list[Image | None] = list(m.images) or [None]
            def create(image: Image | None) -> str:
                return self.cloud.create_sandbox(
                    t3_version=m.t3_version,
                    image_id=None if image is None else image.id,
                    args=sandbox_args(m, res),
                    env=self.sandbox_env(
                        m.id, started_at=started_at, db_backup_stale=image is not None and image.db_backup_stale, rerun_commands=m.rerun_commands
                    ),
                    credentials=credentials,
                )

            restored = self._restore(op_id, m, res, started_at=started_at) if can_restore(m, now_ms=self.clock_ms(), credentials=listed) else None
            if restored is not None:
                sandbox_id, endpoints = restored
                failed: tuple[Image, ...] = ()  # a memory restore boots no image
            else:
                for tried, image in enumerate(candidates):
                    try:
                        try:
                            sandbox_id = create(image)
                        except MissingCredential:
                            # A credential changed while this wake ran, which says nothing about the
                            # image. Try the same image once more with the Secrets that exist now.
                            traceback.print_exc()
                            listed = self.cloud.credentials()
                            credentials = sorted(listed)
                            sandbox_id = create(image)
                        endpoints = {"t3": self.cloud.connect(sandbox_id, T3_PORT), "daemon": self.cloud.connect(sandbox_id, DAEMON_PORT)}
                        if op["kind"] == "wake" and not self.cloud.wait_for_daemon(sandbox_id, endpoints["daemon"], self.machine_secret(m.id)):
                            raise BootFailed(f"the daemon didn't answer within {BOOT_LIMIT_S} s")
                        break
                    except MissingCredential:
                        raise  # fails the operation, and never moves an image to failedImages
                    except Exception:
                        if tried == len(candidates) - 1:
                            raise
                        traceback.print_exc()
                        # Another run of this operation may have started the machine on this sandbox.
                        self._end_unless_current(sandbox_id, self.store.get(m.id))
                        sandbox_id = None
                failed = tuple(i for i in candidates[:tried] if i is not None)
            seen: Machine | None = None

            def start(current: Machine) -> Machine:
                nonlocal seen
                seen = current
                return started(
                    current,
                    sandbox_id=sandbox_id,
                    endpoints=endpoints,
                    resources=res,
                    now_ms=started_at,
                    failed=failed,
                    restored=restored is not None,
                    credentials=listed,
                    op_id=op_id,
                    size=target_size,
                )

            # The machine is read again here, because creating the sandbox takes many seconds and a
            # second run of this operation may have started the machine in that time.
            try:
                if self.store.update(m.id, start) is None:
                    raise RuntimeError(f"machine {m.id} no longer exists")
            except IllegalTransition:
                # Another run of this operation ended it first, often on this same sandbox, because
                # create_sandbox returns the running sandbox with the machine's name.
                self._end_unless_current(sandbox_id, seen)
                self._report_end(op_id, seen)
                return
            self._end_op(op_id, "done")
        except TakenOver:
            self._report_end(op_id, self._read_or_none(m.id))
        except Exception as e:
            self.fail(op_id, f"{type(e).__name__}: {e}", sandbox_id=sandbox_id)

    def _restore(self, op_id: str, m: Machine, res: Resources, *, started_at: int) -> tuple[str, dict[str, Endpoint]] | None:
        """Restores the machine's memory snapshot under its name, and tells the daemon its new sandbox
        id and start time (§4.4). Returns the sandbox and its endpoints, or None if
        the restore failed and a fresh boot may run. Raises TakenOver if another operation took the
        machine, or RestoreCleanupFailed if the broken restored sandbox couldn't be ended."""
        assert m.memory_snapshot_id is not None
        sandbox_id = None
        cleanup_error: Exception | None = None
        try:
            sandbox_id = self.cloud.restore(m.memory_snapshot_id, args=sandbox_args(m, res))
            endpoints = {"t3": self.cloud.connect(sandbox_id, T3_PORT), "daemon": self.cloud.connect(sandbox_id, DAEMON_PORT)}
            # Until the daemon knows its new sandbox id, the controller refuses its heartbeats and sleeps.
            if not self.cloud.tell_restored(sandbox_id, endpoints["daemon"], self.machine_secret(m.id), started_at=started_at):
                raise BootFailed(f"the daemon didn't take its new sandbox id within {RESTORED_LIMIT_S} s")
        except Exception as e:
            traceback.print_exc()
            if isinstance(e, RestoreTagFailed):
                sandbox_id = e.sandbox_id
            if isinstance(e, RestoreCleanupFailed):
                cleanup_error = e
            elif sandbox_id is not None:
                # Another run of this operation may have started the machine on this sandbox.
                current = self._read_or_none(m.id)
                if current is None or current.sandbox_id != sandbox_id:
                    try:
                        self.cloud.terminate(sandbox_id)
                    except Exception as end_err:
                        traceback.print_exc()
                        cleanup_error = RestoreCleanupFailed(f"failed to end restored sandbox {sandbox_id}: {end_err}")
            try:
                if self.store.update(m.id, lambda current: restore_failed(current, op_id=op_id)) is None:
                    raise TakenOver(op_id)
            except IllegalTransition as taken:
                raise TakenOver(op_id) from taken
            except TakenOver:
                raise
            except Exception:
                # The fresh boot still goes ahead unless ending the restored sandbox failed.
                traceback.print_exc()
            if cleanup_error is not None:
                raise cleanup_error
            return None
        return sandbox_id, endpoints

    def _report_sleep_end(self, op_id: str, m: Machine | None) -> None:
        """Ends a sleep operation whose machine has already left stopping. It is done if the machine is
        stopped, or if a wakeAfter sleep already moved it to starting or running with this sequence,
        and failed otherwise."""
        op = self.ops[op_id]
        if m is not None and m.power == "stopped":
            self._end_op(op_id, "done", mode="memory" if m.memory_snapshot_id is not None else "disk")
        elif (
            m is not None
            and op.get("wakeAfter")
            and op.get("sequence") is not None
            and m.last_sleep is not None
            and m.last_sleep.sequence == op["sequence"]
            and m.power in ("starting", "running")
        ):
            was_memory = op.get("requestedMode") == "memory" and (
                m.memory_snapshot_id is not None or m.memory_chain_started_at is not None
            )
            extra = {"wakeOpId": m.start_op_id} if m.power == "starting" and m.start_op_id is not None else {}
            self._end_op(op_id, "done", mode="memory" if was_memory else "disk", **extra)
        else:
            self._end_op(op_id, "failed", error=f"machine is {m.power}" if m else "machine no longer exists")

    def _report_end(self, op_id: str, m: Machine | None) -> None:
        """Ends an operation whose machine has already left starting. It is done if the machine is
        running, and failed otherwise."""
        op = self.ops[op_id]
        if m is not None and m.power == "running":
            self._end_op(op_id, "done")
        else:
            error = (m.error if m else None) or (f"machine is {m.power}" if m else "machine no longer exists")
            self._end_op(op_id, "failed", error=error)

    def _end_unless_current(self, sandbox_id: str | None, m: Machine | None) -> bool:
        """Ends a sandbox this run started, unless machine m runs on it. False if terminate raised."""
        if sandbox_id is None or (m is not None and m.sandbox_id == sandbox_id):
            return True
        try:
            self.cloud.terminate(sandbox_id)
            return True
        except Exception:
            traceback.print_exc()
            return False

    def fail(self, op_id: str, error: str, *, sandbox_id: str | None = None) -> None:
        kind = self.ops[op_id]["kind"]
        if kind == "sleep":
            self._fail_sleep(op_id, error)
        elif kind == "checkpoint":
            self._fail_checkpoint(op_id, error)
        else:
            self._fail_start(op_id, error, sandbox_id=sandbox_id)

    def _fail_sleep(self, op_id: str, error: str, **result: Any) -> None:
        """Ends a sleep as failed and returns its machine to running. The sandbox keeps running, since
        the state names no image of it."""
        op = self.ops[op_id]

        def back_to_running(current: Machine) -> Machine:
            if current.power == "stopping" and not _owns(current.stopping_since, op):
                raise TakenOver(op_id)
            return sleep_failed(current)

        try:
            self.store.update(op["machineId"], back_to_running)
        except TakenOver:
            self._end_op(op_id, "failed", error=error)
            return
        except IllegalTransition:
            self._report_sleep_end(op_id, self.store.get(op["machineId"]))
            return
        except Exception:
            traceback.print_exc()
        self._end_op(op_id, "failed", error=error, **result)

    def _fail_checkpoint(self, op_id: str, error: str, **result: Any) -> None:
        """Ends a checkpoint as failed and clears its machine's mark."""
        op = self.ops[op_id]

        def clear_mark(current: Machine) -> Machine:
            if current.checkpointing_since is not None and not _owns(current.checkpointing_since, op):
                raise TakenOver(op_id)
            return checkpoint_failed(current)

        try:
            self.store.update(op["machineId"], clear_mark)
        except TakenOver:
            pass
        except Exception:
            traceback.print_exc()
        self._end_op(op_id, "failed", error=error, **result)

    def _fail_start(self, op_id: str, error: str, *, sandbox_id: str | None = None) -> None:
        """Ends a create or wake operation as failed, stops its machine and ends the sandbox this run started.
        If another run of the operation already ended it, reports that run's end instead. The
        operation ends even if the state file can't be read or written, so nobody polls it forever."""
        op = self.ops[op_id]
        now_ms = self.clock_ms()
        seen: Machine | None = None

        def stop(current: Machine) -> Machine:
            nonlocal seen
            seen = current
            if current.power == "starting" and current.start_op_id != op_id:
                raise TakenOver(op_id)
            return start_failed(current, error=error, now_ms=now_ms)

        try:
            self.store.update(op["machineId"], stop)
        except TakenOver:
            self._end_unless_current(sandbox_id, seen)
            self._end_op(op_id, "failed", error=error)
            return
        except IllegalTransition:
            self._end_unless_current(sandbox_id, seen)
            self._report_end(op_id, seen)
            return
        except Exception:
            traceback.print_exc()
            # The write failed, often because another run holds the lease after starting the
            # machine on this same sandbox. A read doesn't take the lease, so it can still tell.
            seen = self._read_or_none(op["machineId"])
            if seen is not None and seen.power != "starting":
                self._end_unless_current(sandbox_id, seen)
                self._report_end(op_id, seen)
                return
        self._end_unless_current(sandbox_id, None)
        self._end_op(op_id, "failed", error=error)

    def _read_or_none(self, machine_id: str) -> Machine | None:
        try:
            return self.store.get(machine_id)
        except Exception:
            traceback.print_exc()
            return None

    def terminate(self, machine_id: str) -> Machine | None:
        """Marks the machine stopping, ends its sandbox without a snapshot and marks it stopped. None
        if the machine doesn't exist. Raises Busy, or the Cloud's error if the sandbox won't end."""
        now_ms = self.clock_ms()
        m = self._end(machine_id, now_ms=now_ms)
        if m is None or m.power == "stopped":
            return m
        return self.store.update(machine_id, lambda current: terminated(current, now_ms=now_ms))

    def _end(self, machine_id: str, *, now_ms: int) -> Machine | None:
        """Marks the machine stopping and ends its sandbox. Returns the machine as marked, which is
        still stopping, or stopped if it was already. None if it doesn't exist."""
        m = self.store.update(machine_id, lambda current: ending(without_dead_marks(current, now_ms=now_ms), now_ms=now_ms))
        if m is None or m.power == "stopped" or m.sandbox_id is None:
            return m
        try:
            self.cloud.terminate(m.sandbox_id)
        except Exception:
            try:
                self.store.update(machine_id, end_failed)
            except Exception:
                # The stopping mark expires after 20 minutes instead (§6.2).
                traceback.print_exc()
            raise
        return m

    def delete(self, machine_id: str) -> bool:
        """Ends the machine's sandbox, deletes its state, then its images and failed images. False if
        the machine doesn't exist. Raises as terminate does, before deleting anything, or if the state
        won't go, before deleting any image. The machine stays stopping until its state is gone, so a
        wake in the meantime is busy and boots nothing."""
        now_ms = self.clock_ms()
        m = self._end(machine_id, now_ms=now_ms)
        if m is None:
            return False

        def still_ours(current: Machine) -> None:
            if current.power == "stopped":
                check_idle(current)
            elif current.power != "stopping" or current.stopping_since != m.stopping_since:
                raise Busy(f"machine {machine_id} is {current.power}")

        def ended(current: Machine) -> Machine:
            # The sandbox has ended, so the machine is stopped, not running. A stopping mark that
            # isn't this delete's belongs to an operation that began after this one's expired.
            if current.power == "stopping" and current.stopping_since != m.stopping_since:
                return current
            return terminated(current, now_ms=now_ms)

        try:
            removed = self.store.delete(machine_id, check=still_ours, deleted_at=now_ms)
        except Exception:
            if m.power == "stopping":
                try:
                    self.store.update(machine_id, ended)
                except Exception:
                    traceback.print_exc()
            raise
        if not removed:
            return False
        for image in [*m.images, *m.failed_images]:
            # An image that is already gone must not block the delete, so a failure only leaks it.
            self._delete_image(image.id)
        return True

    def new_endpoints(self, machine_id: str) -> Machine | None:
        """Makes fresh connect tokens for the machine's sandbox and stores them. None if the machine
        doesn't exist. Raises Busy or NotRunning, or StaleSandbox if the machine moved to another
        sandbox while the tokens were made."""
        m = self.machine(machine_id)
        if m is None:
            return None
        check_connectable(m)
        sandbox_id = m.sandbox_id
        try:
            endpoints = {"t3": self.cloud.connect(sandbox_id, T3_PORT), "daemon": self.cloud.connect(sandbox_id, DAEMON_PORT)}
        except Exception as e:
            # The sandbox may have ended because the machine slept, ended or moved meanwhile, which
            # the machine's state now says.
            seen = self.machine(machine_id)
            if seen is None:
                return None
            check_connectable(seen)
            if seen.sandbox_id != sandbox_id:
                raise StaleSandbox(f"machine {machine_id} moved to sandbox {seen.sandbox_id}") from e
            raise ConnectFailed(f"{type(e).__name__}: {e}") from e
        now_ms = self.clock_ms()

        def reconnect(current: Machine) -> Machine:
            return reconnected(without_dead_marks(current, now_ms=now_ms), sandbox_id=sandbox_id, endpoints=endpoints)

        return self.store.update(machine_id, reconnect)

    def resize(self, machine_id: str, *, size: str) -> Machine | None:
        """Sets pending_size for the next wake, or clears it when size matches the current size (§9.5).
        Raises UnknownSize before reading or writing state. None if the machine doesn't exist."""
        resources(size)
        now_ms = self.clock_ms()
        return self.store.update(machine_id, lambda m: resized(without_dead_marks(m, now_ms=now_ms), size=size))

    def set_settings(self, machine_id: str, *, rerun_commands: bool) -> Machine | None:
        """Saves the machine's settings. A fresh boot reads them, so they apply from the next one (§4.4).
        None if the machine doesn't exist."""
        now_ms = self.clock_ms()
        return self.store.update(machine_id, lambda m: replace(without_dead_marks(m, now_ms=now_ms), rerun_commands=rerun_commands))

    def heartbeat(self, machine_id: str, *, sandbox_id: str, next_due_at: int | None, keep_awake_until: int) -> bool:
        """Records a daemon's heartbeat. False if the machine doesn't exist. Raises StaleSandbox."""
        now_ms = self.clock_ms()

        def change(m: Machine) -> Machine:
            return heartbeat(m, sandbox_id=sandbox_id, next_due_at=next_due_at, keep_awake_until=keep_awake_until, now_ms=now_ms)

        return self.store.update(machine_id, change) is not None

    def put_credential(self, kind: str, values: Any) -> None:
        """Raises UnknownCredentialKind, or InvalidCredential unless values holds exactly the kind's
        keys, each a string in its key's form."""
        keys = credential_keys(kind)
        if not isinstance(values, dict) or set(values) != set(keys):
            raise InvalidCredential(f"values must hold exactly {sorted(keys)}")
        for key, (form, rule) in keys.items():
            if not isinstance(values[key], str) or not form.fullmatch(values[key]):
                raise InvalidCredential(f"{key} {rule}")
        self.cloud.put_credential(kind, values)

    def delete_credential(self, kind: str) -> bool:
        """Raises UnknownCredentialKind. False if the credential isn't set."""
        credential_keys(kind)
        return self.cloud.delete_credential(kind)

    def credentials(self) -> list[dict[str, Any]]:
        return [{"kind": kind, "setAt": set_at} for kind, set_at in sorted(self.cloud.credentials().items())]

    def op(self, op_id: str) -> dict[str, Any] | None:
        return self.ops.get(op_id)

    def machine(self, machine_id: str) -> Machine | None:
        m = self.store.get(machine_id)
        return None if m is None else without_dead_marks(m, now_ms=self.clock_ms())
