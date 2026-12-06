"""A machine's state file and the transitions the controller makes to it (implementation.md §6.2, §9)."""

import math
from collections.abc import Callable
from dataclasses import dataclass, field, replace
from typing import Any, Literal

from .sizes import Resources
from .usage import closed_runs

KEPT_IMAGES = 2  # a wake can fall back to the older one (§4.1)
DUE_WAKE_LEAD_MS = 2 * 60_000  # the timer wakes a machine this long before its work is due (§6.4)
DUE_WAKE_GIVE_UP_MS = 60 * 60_000  # a due wake that keeps failing is tried until the work is this overdue (§6.4)
DUE_WAKE_GAP_MS = 15 * 60_000  # the timer wakes a machine for due work at most this often (§15.2)
WAKE_AFTER_GAP_MS = 10 * 60_000  # a sleep with wakeAfter wakes a machine at most this often (§15.2)
MEMORY_CHAIN_MS = 6 * 24 * 3600_000  # Modal keeps a chain's memory snapshots 7 days from its first, so stop at 6 (§4.4)
CHECKPOINT_AFTER_MS = 2 * 3600_000  # a machine running this long since its last snapshot gets a checkpoint (§9.7)
CHECKPOINT_RETRY_MS = 15 * 60_000  # the timer tries a failed checkpoint again this long after it began (§9.7)
ROLLOVER_SOFT_MS = 23 * 60 * 60_000  # from this age the daemon sleeps an idle machine, and checkpoints stop (§9.6)
ROLLOVER_FORCED_MS = (23 * 60 + 40) * 60_000  # the daemon rolls a sandbox this old over even if an agent works (§9.6)
ROLLOVER_CALL_MS = (23 * 60 + 45) * 60_000  # the timer asks the daemon of a sandbox this old to roll over (§9.6)
ROLLOVER_TAKEOVER_MS = (23 * 60 + 50) * 60_000  # from this age the controller rolls over a sandbox its daemon won't (§9.6)
# Modal has ended a sandbox this old, so there is nothing left to save. startedAt comes before the
# sandbox started, so this leaves an hour for the boot.
ROLLOVER_GIVE_UP_MS = 25 * 60 * 60_000
DEAD_MARK_MS = 20 * 60_000  # a stopping or checkpointing mark this old means its worker died (§6.2)

Power = Literal["starting", "running", "stopping", "stopped"]  # stopping while a sleep's snapshot runs


class IllegalTransition(Exception):
    pass


class Busy(Exception):
    """Another operation is starting, sleeping or checkpointing the machine (§6.2)."""


class NotRunning(Exception):
    """The machine has no sandbox to act on."""


class TooSoon(Exception):
    """The timer woke this machine for due work less than 15 minutes ago (§15.2)."""


class NotDue(Exception):
    """The machine changed since the timer read it, and has no work due now."""


class StaleSandbox(Exception):
    """A daemon spoke for a sandbox that isn't the machine's current one."""


class BudgetExceeded(Exception):
    """The UTC month's spending has reached the monthly budget, so nothing new may boot (§6.5)."""

    def __init__(self, *, spent_usd: float, monthly_usd: float):
        super().__init__(f"spending of ${spent_usd:.2f} this month has reached the ${monthly_usd:.2f} monthly budget")
        self.spent_usd = spent_usd
        self.monthly_usd = monthly_usd


# Passed to waking as blocked, it is raised only when the wake would boot a sandbox. The caller then
# reads spending, which it can't read under the lease, and tries again (§6.5).
WOULD_BOOT = BudgetExceeded(spent_usd=math.nan, monthly_usd=math.nan)


@dataclass(frozen=True)
class Endpoint:
    """A connect URL and its token for one port (ADR 0003)."""

    url: str
    token: str


@dataclass(frozen=True)
class Image:
    """A saved copy of a machine's disk, which a wake can boot from (§4.1)."""

    id: str
    kind: Literal["sleep", "checkpoint"]
    taken_at: int
    # A takeover's image whose database backup marker couldn't be removed. The backup may be a
    # checkpoint's, older than the live database, so a fresh boot from it ignores the backup (§9.6).
    db_backup_stale: bool = False

    def to_json(self) -> dict[str, Any]:
        doc: dict[str, Any] = {"id": self.id, "kind": self.kind, "takenAt": self.taken_at}
        if self.db_backup_stale:
            doc["dbBackupStale"] = True
        return doc

    @classmethod
    def from_json(cls, doc: dict[str, Any]) -> "Image":
        return cls(id=doc["id"], kind=doc["kind"], taken_at=doc["takenAt"], db_backup_stale=doc.get("dbBackupStale") is True)


@dataclass(frozen=True)
class LastSleep:
    """The sleep sequence and capture acknowledgement recorded by the last sleep (§6.2, §10.4)."""

    sequence: int
    acked: bool

    def to_json(self) -> dict[str, Any]:
        return {"sequence": self.sequence, "acked": self.acked}

    @classmethod
    def from_json(cls, doc: dict[str, Any]) -> "LastSleep":
        return cls(sequence=doc["sequence"], acked=bool(doc["acked"]))


@dataclass(frozen=True)
class Machine:
    id: str
    name: str
    size: str
    t3_version: str
    power: Power
    images: list[Image] = field(default_factory=list)  # newest first, [] means the base image
    sandbox_id: str | None = None
    started_at: int = 0
    stopped_at: int = 0
    endpoints: dict[str, Endpoint] | None = None  # "t3" and "daemon"
    runs: list[dict[str, Any]] = field(default_factory=list)
    error: str | None = None
    last_heartbeat_at: int = 0
    next_due_at: int | None = None  # ms since epoch, from the daemon (§6.4)
    keep_awake_until: int = 0
    stopping_since: int | None = None  # ms since epoch, while a sleep's snapshot runs
    sleep_op_id: str | None = None  # the active sleep operation, while stopping. A retry for the same sequence joins it
    sleep_sequence: int | None = None  # sequence of the active sleep operation, for idempotent retries
    failed_images: list[Image] = field(default_factory=list)  # images a wake couldn't boot, kept but never booted
    restored_from_previous: bool = False  # the last wake fell back to an older image
    checkpointing_since: int | None = None  # ms since epoch, while a checkpoint's snapshot runs
    checkpoint_tried_at: int | None = None  # ms since epoch of the last checkpoint begun. A failed one waits 15 minutes (§9.7)
    start_op_id: str | None = None  # the create or wake operation, while starting. A second wake joins it
    wake_log: list[int] = field(default_factory=list)  # ms since epoch of the timer's recent due wakes, newest first
    wake_after_log: list[int] = field(default_factory=list)  # ms since epoch of recent wakeAfter wakes, newest first
    last_sleep: LastSleep | None = None  # sequence and ack status of the last sleep (§6.2)
    last_sleep_op_id: str | None = None  # the operation id of the last committed sleep, for wakeAfter tracking
    cost_by_day: dict[str, float] = field(default_factory=dict)  # UTC day "YYYY-MM-DD" -> dollars, from per-tag stats (§6.4)
    stats_until: int | None = None  # ms since epoch, the end of the last stats that reached cost_by_day
    pending_size: str | None = None  # applied at the next wake (§9.5)
    memory_snapshot_id: str | None = None  # the last memory sleep's snapshot, which a wake can restore (§4.4)
    memory_chain_started_at: int | None = None  # ms since epoch of the first memory snapshot since the last fresh boot
    boot_credentials: dict[str, int] | None = None  # each credential kind's set time at the last fresh boot
    memory_fallbacks: int = 0  # memory snapshots and restores that failed in a row, for the laptop's notification at 3
    sleep_failures: int = 0  # sleeps in a row that saved nothing, takeovers included, for the laptop's notification at 3
    disk_saved: bool = False  # this stopping mark's disk image is already recorded, so a replay skips snapshot_filesystem
    rerun_commands: bool = True  # a fresh boot reruns the commands recorded in T3's terminals (§4.4)

    def to_json(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "size": self.size,
            "t3Version": self.t3_version,
            "power": self.power,
            "images": [i.to_json() for i in self.images],
            "sandboxId": self.sandbox_id,
            "startedAt": self.started_at,
            "stoppedAt": self.stopped_at,
            "endpoints": None
            if self.endpoints is None
            else {k: {"url": e.url, "token": e.token} for k, e in self.endpoints.items()},
            "runs": [dict(r) for r in self.runs],
            "error": self.error,
            "lastHeartbeatAt": self.last_heartbeat_at,
            "nextDueAt": self.next_due_at,
            "keepAwakeUntil": self.keep_awake_until,
            "stoppingSince": self.stopping_since,
            "sleepOpId": self.sleep_op_id,
            "sleepSequence": self.sleep_sequence,
            "failedImages": [i.to_json() for i in self.failed_images],
            "restoredFromPrevious": self.restored_from_previous,
            "checkpointingSince": self.checkpointing_since,
            "checkpointTriedAt": self.checkpoint_tried_at,
            "startOpId": self.start_op_id,
            "wakeLog": list(self.wake_log),
            "wakeAfterLog": list(self.wake_after_log),
            "lastSleep": None if self.last_sleep is None else self.last_sleep.to_json(),
            "lastSleepOpId": self.last_sleep_op_id,
            "costByDay": dict(self.cost_by_day),
            "statsUntil": self.stats_until,
            "pendingSize": self.pending_size,
            "memorySnapshotId": self.memory_snapshot_id,
            "memoryChainStartedAt": self.memory_chain_started_at,
            "bootCredentials": None if self.boot_credentials is None else dict(self.boot_credentials),
            "memoryFallbacks": self.memory_fallbacks,
            "sleepFailures": self.sleep_failures,
            "diskSaved": self.disk_saved,
            "rerunCommands": self.rerun_commands,
        }

    @classmethod
    def from_json(cls, doc: dict[str, Any]) -> "Machine":
        endpoints = doc.get("endpoints")
        return cls(
            id=doc["id"],
            name=doc["name"],
            size=doc["size"],
            t3_version=doc["t3Version"],
            power=doc["power"],
            images=[Image.from_json(i) for i in doc.get("images", [])],
            sandbox_id=doc.get("sandboxId"),
            started_at=doc.get("startedAt", 0),
            stopped_at=doc.get("stoppedAt", 0),
            endpoints=None if endpoints is None else {k: Endpoint(**e) for k, e in endpoints.items()},
            runs=[dict(r) for r in doc.get("runs", [])],
            error=doc.get("error"),
            last_heartbeat_at=doc.get("lastHeartbeatAt", 0),
            next_due_at=doc.get("nextDueAt"),
            keep_awake_until=doc.get("keepAwakeUntil", 0),
            stopping_since=doc.get("stoppingSince"),
            sleep_op_id=doc.get("sleepOpId"),
            sleep_sequence=doc.get("sleepSequence"),
            failed_images=[Image.from_json(i) for i in doc.get("failedImages", [])],
            restored_from_previous=doc.get("restoredFromPrevious", False),
            checkpointing_since=doc.get("checkpointingSince"),
            checkpoint_tried_at=doc.get("checkpointTriedAt"),
            start_op_id=doc.get("startOpId"),
            wake_log=list(doc.get("wakeLog", [])),
            wake_after_log=list(doc.get("wakeAfterLog", [])),
            last_sleep=None if doc.get("lastSleep") is None else LastSleep.from_json(doc["lastSleep"]),
            last_sleep_op_id=doc.get("lastSleepOpId"),
            cost_by_day=dict(doc.get("costByDay", {})),
            stats_until=doc.get("statsUntil"),
            pending_size=doc.get("pendingSize"),
            memory_snapshot_id=doc.get("memorySnapshotId"),
            memory_chain_started_at=doc.get("memoryChainStartedAt"),
            boot_credentials=None if doc.get("bootCredentials") is None else dict(doc["bootCredentials"]),
            memory_fallbacks=doc.get("memoryFallbacks", 0),
            sleep_failures=doc.get("sleepFailures", 0),
            disk_saved=doc.get("diskSaved", False),
            rerun_commands=doc.get("rerunCommands", True),
        )


def new_machine(*, id: str, name: str, size: str, t3_version: str, start_op_id: str | None = None) -> Machine:
    return Machine(id=id, name=name, size=size, t3_version=t3_version, power="starting", start_op_id=start_op_id)


def started(
    m: Machine,
    *,
    sandbox_id: str,
    endpoints: dict[str, Endpoint],
    resources: Resources,
    now_ms: int,
    failed: tuple[Image, ...] = (),
    restored: bool = False,
    credentials: dict[str, int] | None = None,
    op_id: str | None = None,
    size: str | None = None,
) -> Machine:
    """failed holds the newer images this wake couldn't boot. They move to failed_images, so a later
    sleep can't prune the image that did boot in their favour. restored marks a memory restore, which
    continues the memory chain. A fresh boot ends it and records credentials, the set time of each
    credential Secret it got. size names the size this sandbox actually booted with."""
    if m.power != "starting" or (op_id is not None and m.start_op_id != op_id):
        raise IllegalTransition(f"machine {m.id} is {m.power} with operation {m.start_op_id}, not starting with {op_id}")
    actual_size = m.size if size is None else size
    pending_size = None if m.pending_size == actual_size else m.pending_size
    run = {
        "sandboxId": sandbox_id,
        "start": now_ms,
        "end": 0,
        "cpuLimit": resources.cpu[1],
        "memLimitGiB": resources.memory_mib[1] // 1024,
    }
    return replace(
        m,
        size=actual_size,
        pending_size=pending_size,
        power="running",
        sandbox_id=sandbox_id,
        started_at=now_ms,
        endpoints=endpoints,
        runs=[*m.runs, run],
        error=None,
        images=[i for i in m.images if i not in failed],
        failed_images=[*m.failed_images, *failed],
        restored_from_previous=m.restored_from_previous or bool(failed),
        start_op_id=None,
        memory_snapshot_id=None,  # a restore uses it up, and a fresh boot makes it stale
        memory_chain_started_at=m.memory_chain_started_at if restored else None,
        boot_credentials=m.boot_credentials if restored else credentials,
        memory_fallbacks=0 if restored else m.memory_fallbacks,
    )


def start_failed(m: Machine, *, error: str, now_ms: int) -> Machine:
    if m.power != "starting":
        raise IllegalTransition(f"machine {m.id} is {m.power}, not starting")
    # A failed wake keeps the time the machine last slept, since it never ran. A failed create has none.
    stopped_at = m.stopped_at or now_ms
    return replace(m, power="stopped", sandbox_id=None, endpoints=None, stopped_at=stopped_at, error=error, start_op_id=None)


def heartbeat(m: Machine, *, sandbox_id: str, next_due_at: int | None, keep_awake_until: int, now_ms: int) -> Machine:
    m = without_dead_marks(m, now_ms=now_ms)
    if m.power != "running" or m.sandbox_id != sandbox_id:
        raise StaleSandbox(f"sandbox {sandbox_id} is not machine {m.id}'s current sandbox")
    return replace(m, last_heartbeat_at=now_ms, next_due_at=next_due_at, keep_awake_until=keep_awake_until)


def without_dead_marks(m: Machine, *, now_ms: int) -> Machine:
    """A machine whose sleep's or checkpoint's worker died is running again, since its sandbox may
    still be. Cleanup ends the sandbox if it isn't. A dead sleep that saved no disk counts as a failed
    sleep. Clearing the mark in the same step keeps a later call from counting it again."""
    if m.power == "stopping" and m.stopping_since is not None and now_ms - m.stopping_since > DEAD_MARK_MS:
        m = replace(
            m,
            power="running",
            stopping_since=None,
            disk_saved=False,
            sleep_op_id=None,
            sleep_sequence=None,
            sleep_failures=m.sleep_failures if m.disk_saved else m.sleep_failures + 1,
        )
    if m.checkpointing_since is not None and now_ms - m.checkpointing_since > DEAD_MARK_MS:
        m = replace(m, checkpointing_since=None)
    return m


def check_idle(m: Machine) -> None:
    """Raises Busy while another operation is starting, sleeping or checkpointing the machine."""
    if m.power in ("starting", "stopping"):
        raise Busy(f"machine {m.id} is {m.power}")
    if m.checkpointing_since is not None:
        raise Busy(f"machine {m.id} is checkpointing")


def stopping(
    m: Machine,
    *,
    sandbox_id: str,
    now_ms: int,
    op_id: str | None = None,
    sequence: int | None = None,
    is_running: Callable[[str], bool] | None = None,
    takeover: bool = False,
) -> Machine:
    """A sleep has begun. Only the machine's current sandbox can ask for one. A retry for the same
    sandbox and non-null sequence while the sleep operation is still running joins that operation.
    A takeover, which begins only from 23 hours 50 minutes, goes ahead over a checkpoint's mark,
    since Modal ends the sandbox at 24 hours whatever the checkpoint does (§9.6)."""
    m = without_dead_marks(m, now_ms=now_ms)
    if takeover:
        m = replace(m, checkpointing_since=None)
    if (
        sequence is not None
        and m.power == "stopping"
        and m.sandbox_id == sandbox_id
        and m.sleep_sequence == sequence
        and m.sleep_op_id is not None
        and (is_running is None or is_running(m.sleep_op_id))
    ):
        return m
    check_idle(m)
    if m.power != "running" or m.sandbox_id != sandbox_id:
        raise StaleSandbox(f"sandbox {sandbox_id} is not machine {m.id}'s current sandbox")
    return replace(m, power="stopping", stopping_since=now_ms, disk_saved=False, sleep_op_id=op_id, sleep_sequence=sequence)


def slept(m: Machine, *, image: Image, now_ms: int, last_sleep: LastSleep | None = None) -> Machine:
    if m.power != "stopping":
        raise IllegalTransition(f"machine {m.id} is {m.power}, not stopping")
    return replace(
        m,
        power="stopped",
        sandbox_id=None,
        endpoints=None,
        stopped_at=now_ms,
        stopping_since=None,
        runs=closed_runs(m.runs, now_ms=now_ms),
        images=[image, *m.images][:KEPT_IMAGES],
        restored_from_previous=False,
        memory_snapshot_id=None,
        memory_chain_started_at=None,
        sleep_failures=0,
        disk_saved=False,
        sleep_op_id=None,
        sleep_sequence=None,
        last_sleep=last_sleep,
        last_sleep_op_id=m.sleep_op_id,
    )


def resized(m: Machine, *, size: str) -> Machine:
    """Sets pending_size for the next wake, or clears it when size matches the current size. While
    starting with an earlier pending_size in flight, keeps size as pending_size so a boot already
    running at the earlier pending_size still records the requested revert."""
    if size == m.size and not (m.power == "starting" and m.pending_size is not None):
        return replace(m, pending_size=None)
    return replace(m, pending_size=size)


def in_memory_chain(m: Machine, *, now_ms: int) -> bool:
    """Whether a memory snapshot taken now, or one already taken, is younger than MEMORY_CHAIN_MS
    counted from its chain's first snapshot. A machine with no chain starts one."""
    return m.memory_chain_started_at is None or now_ms - m.memory_chain_started_at < MEMORY_CHAIN_MS


def can_sleep_in_memory(m: Machine, *, now_ms: int) -> bool:
    """A memory sleep asked for now goes ahead. Otherwise the sleep is a disk sleep (§4.4). A restore
    keeps the size, so a pending resize needs a fresh boot."""
    return m.pending_size is None and in_memory_chain(m, now_ms=now_ms)


def can_restore(m: Machine, *, now_ms: int, credentials: dict[str, int]) -> bool:
    """A wake now restores the machine's memory snapshot. Otherwise it is a fresh boot (§4.4). A
    restore keeps the environment of the last fresh boot and gets no Secrets, so credentials, each
    credential Secret's set time now, must match the ones that boot got."""
    return (
        m.memory_snapshot_id is not None
        and m.pending_size is None
        and in_memory_chain(m, now_ms=now_ms)
        and m.boot_credentials == credentials
    )


def disk_saved(m: Machine, *, image: Image) -> Machine:
    """A memory sleep saved the disk. The machine stays stopping while its memory snapshot runs,
    since the sandbox still runs until that snapshot ends it (§4.4). If this stopping mark already
    recorded its disk image, returns m unchanged so a replay never prunes the prior fallback image."""
    if m.power != "stopping":
        raise IllegalTransition(f"machine {m.id} is {m.power}, not stopping")
    if m.disk_saved:
        return m
    return replace(m, images=[image, *m.images][:KEPT_IMAGES], disk_saved=True)


def memory_slept(m: Machine, *, snapshot_id: str, now_ms: int, last_sleep: LastSleep | None = None) -> Machine:
    """The memory snapshot ended the sandbox. The disk image is already recorded."""
    if m.power != "stopping":
        raise IllegalTransition(f"machine {m.id} is {m.power}, not stopping")
    return replace(
        m,
        power="stopped",
        sandbox_id=None,
        endpoints=None,
        stopped_at=now_ms,
        stopping_since=None,
        runs=closed_runs(m.runs, now_ms=now_ms),
        restored_from_previous=False,
        memory_snapshot_id=snapshot_id,
        memory_chain_started_at=now_ms if m.memory_chain_started_at is None else m.memory_chain_started_at,
        memory_fallbacks=0,
        sleep_failures=0,
        disk_saved=False,
        sleep_op_id=None,
        sleep_sequence=None,
        last_sleep=last_sleep,
        last_sleep_op_id=m.sleep_op_id,
    )


def memory_sleep_failed(m: Machine, *, now_ms: int, last_sleep: LastSleep | None = None) -> Machine:
    """The memory snapshot failed after the disk image was recorded, so the sleep ends as a disk
    sleep and the next wake is a fresh boot (§4.4)."""
    if m.power != "stopping":
        raise IllegalTransition(f"machine {m.id} is {m.power}, not stopping")
    return replace(
        m,
        power="stopped",
        sandbox_id=None,
        endpoints=None,
        stopped_at=now_ms,
        stopping_since=None,
        runs=closed_runs(m.runs, now_ms=now_ms),
        restored_from_previous=False,
        memory_snapshot_id=None,
        memory_chain_started_at=None,
        memory_fallbacks=m.memory_fallbacks + 1,
        sleep_failures=0,
        disk_saved=False,
        sleep_op_id=None,
        sleep_sequence=None,
        last_sleep=last_sleep,
        last_sleep_op_id=m.sleep_op_id,
    )


def restore_failed(m: Machine, *, op_id: str) -> Machine:
    """The wake op_id couldn't restore the memory snapshot and goes on to a fresh boot. The snapshot
    is never tried again, even if that boot fails too (§4.4)."""
    if m.power != "starting" or m.start_op_id != op_id:
        raise IllegalTransition(f"machine {m.id} is {m.power} with operation {m.start_op_id}, not starting with {op_id}")
    return replace(m, memory_snapshot_id=None, memory_fallbacks=m.memory_fallbacks + 1)


def sleep_failed(m: Machine) -> Machine:
    """The sleep saved nothing, so the sandbox keeps running."""
    if m.power != "stopping":
        raise IllegalTransition(f"machine {m.id} is {m.power}, not stopping")
    return replace(
        m,
        power="running",
        stopping_since=None,
        disk_saved=False,
        sleep_op_id=None,
        sleep_sequence=None,
        sleep_failures=m.sleep_failures + 1,
    )


def checkpointing(m: Machine, *, now_ms: int) -> Machine:
    """A checkpoint has begun. The machine stays running."""
    m = without_dead_marks(m, now_ms=now_ms)
    check_idle(m)
    if m.power != "running":
        raise NotRunning(f"machine {m.id} is {m.power}")
    return replace(m, checkpointing_since=now_ms, checkpoint_tried_at=now_ms)


def rollover_at(m: Machine) -> int | None:
    """When a running machine rolls over at the latest, ms since epoch, or None if it isn't running (§9.6)."""
    return m.started_at + ROLLOVER_FORCED_MS if m.power == "running" else None


def rollover_is_due(m: Machine, *, now_ms: int) -> bool:
    """Whether the timer asks the machine's daemon to roll over: its sandbox runs, is 23 hours 45
    minutes old, and no sleep is under way. A checkpoint holds it off only until the takeover at 23
    hours 50 minutes (§9.6). From 25 hours Modal has ended the sandbox, so the timer leaves it to the
    reconcile. The caller drops dead marks first."""
    age = now_ms - m.started_at
    if m.power != "running" or not ROLLOVER_CALL_MS <= age < ROLLOVER_GIVE_UP_MS:
        return False
    return m.checkpointing_since is None or age >= ROLLOVER_TAKEOVER_MS


def checkpoint_is_due(m: Machine, *, now_ms: int) -> bool:
    """Whether the machine has run for more than 2 hours since its sandbox started or its newest image
    was taken (§9.7). An idle machine sleeps within about an hour, so this long awake counts as busy.
    From 23 hours a machine gets none, so no checkpoint can hold off its rollover (§9.6)."""
    if m.power != "running" or m.checkpointing_since is not None:
        return False
    if now_ms - m.started_at >= ROLLOVER_SOFT_MS:
        return False
    if m.checkpoint_tried_at is not None and now_ms - m.checkpoint_tried_at < CHECKPOINT_RETRY_MS:
        return False
    last_saved = max([m.started_at, *(i.taken_at for i in m.images[:1])])
    return now_ms - last_saved >= CHECKPOINT_AFTER_MS


def due_checkpointing(m: Machine, *, now_ms: int) -> Machine:
    """A checkpoint the timer begins, checked again under the lease so 2 timer runs begin only one."""
    m = without_dead_marks(m, now_ms=now_ms)
    if not checkpoint_is_due(m, now_ms=now_ms):
        raise NotDue(f"machine {m.id} needs no checkpoint")
    return checkpointing(m, now_ms=now_ms)


def checkpointed(m: Machine, *, image: Image) -> Machine:
    if m.power != "running" or m.checkpointing_since is None:
        raise IllegalTransition(f"machine {m.id} is {m.power} with no checkpoint in progress")
    # The other image kept is the last sleep's, taken with T3 stopped, or else the newest (§9.7).
    older = next((i for i in m.images if i.kind == "sleep"), None) or next(iter(m.images), None)
    return replace(m, images=[image] if older is None else [image, older], checkpointing_since=None)


def checkpoint_failed(m: Machine) -> Machine:
    if m.checkpointing_since is None:
        raise IllegalTransition(f"machine {m.id} has no checkpoint in progress")
    return replace(m, checkpointing_since=None)


def check_connectable(m: Machine) -> None:
    """Raises Busy while the machine starts or stops, and NotRunning when it is stopped. A checkpoint
    doesn't change the sandbox, so it doesn't stop new tokens."""
    if m.power in ("starting", "stopping"):
        raise Busy(f"machine {m.id} is {m.power}")
    if m.power != "running":
        raise NotRunning(f"machine {m.id} is {m.power}")


def reconnected(m: Machine, *, sandbox_id: str, endpoints: dict[str, Endpoint]) -> Machine:
    """New connect tokens for the machine's sandbox. The old ones keep working until they expire."""
    check_connectable(m)
    if m.sandbox_id != sandbox_id:
        raise StaleSandbox(f"machine {m.id} moved from sandbox {sandbox_id} to {m.sandbox_id}")
    return replace(m, endpoints=endpoints)


def ending(m: Machine, *, now_ms: int) -> Machine:
    """Terminate or delete will end the sandbox without a snapshot. The machine is stopping until it
    has, so a sleep or wake in the meantime is busy. A stopped machine has no sandbox to end."""
    check_idle(m)
    if m.power == "stopped":
        return m
    return replace(m, power="stopping", stopping_since=now_ms, disk_saved=False, sleep_op_id=None, sleep_sequence=None)


def end_failed(m: Machine) -> Machine:
    """The sandbox wouldn't end, so the machine is running again."""
    if m.power != "stopping":
        raise IllegalTransition(f"machine {m.id} is {m.power}, not stopping")
    return replace(m, power="running", stopping_since=None, disk_saved=False, sleep_op_id=None, sleep_sequence=None)


def terminated(m: Machine, *, now_ms: int) -> Machine:
    """The sandbox ended without a snapshot. The images stay."""
    if m.power == "stopped":
        return m
    if m.power != "stopping":
        raise IllegalTransition(f"machine {m.id} is {m.power}, not stopping")
    return replace(
        m,
        power="stopped",
        sandbox_id=None,
        endpoints=None,
        stopped_at=now_ms,
        stopping_since=None,
        runs=closed_runs(m.runs, now_ms=now_ms),
        disk_saved=False,
        sleep_op_id=None,
        sleep_sequence=None,
        last_sleep_op_id=None,
    )


def work_is_due(m: Machine, *, now_ms: int) -> bool:
    """A sleeping machine whose work is due within DUE_WAKE_LEAD_MS, became due after it slept, and
    is at most DUE_WAKE_GIVE_UP_MS overdue (§6.4)."""
    due = m.next_due_at
    if m.power != "stopped" or due is None or due <= m.stopped_at:
        return False
    return -DUE_WAKE_GIVE_UP_MS <= due - now_ms <= DUE_WAKE_LEAD_MS


def due_wake_undone(m: Machine, *, at: int) -> Machine:
    """Takes back the due wake logged at `at`, whose operation never started, so it doesn't count
    toward the 15-minute limit."""
    return replace(m, wake_log=[t for t in m.wake_log if t != at])


def wake_after_undone(m: Machine, *, at: int) -> Machine:
    """Takes back the wakeAfter logged at `at`, whose operation never started, so it doesn't count
    toward the 10-minute limit."""
    return replace(m, wake_after_log=[t for t in m.wake_after_log if t != at])


def waking(
    m: Machine,
    *,
    op_id: str,
    now_ms: int,
    is_running: Callable[[str], bool],
    due: bool = False,
    wake_after: bool = False,
    blocked: BudgetExceeded | None = None,
) -> Machine:
    """A machine that is already starting keeps its operation while is_running says that operation
    still runs, and this wake joins it. If the operation ended without writing the machine, this
    wake replaces it. A running machine is returned unchanged, since another wake finished first.
    A due wake, from the timer, checks again under the lease that the work is still due, and raises
    NotDue if not. It is refused with TooSoon within DUE_WAKE_GAP_MS of the last one. A wake_after
    wake, from a sleep request, is refused with TooSoon within WAKE_AFTER_GAP_MS of the last one.
    blocked, if set, is raised in place of starting a new wake, so joining a wake or finding the
    machine running is never blocked, and a blocked wake doesn't count toward either gap."""
    m = without_dead_marks(m, now_ms=now_ms)
    if due:
        if not work_is_due(m, now_ms=now_ms):
            raise NotDue(f"machine {m.id} has no work due")
        if m.wake_log and now_ms - m.wake_log[0] < DUE_WAKE_GAP_MS:
            raise TooSoon(f"the timer woke machine {m.id} for due work less than 15 minutes ago")
        if blocked:
            raise blocked
        return replace(m, power="starting", error=None, start_op_id=op_id, wake_log=[now_ms, *m.wake_log][:2])
    if m.power == "running":
        return m
    if m.power == "starting" and m.start_op_id is not None:
        if is_running(m.start_op_id):
            return m
        if wake_after and m.wake_after_log and now_ms - m.wake_after_log[0] < WAKE_AFTER_GAP_MS:
            raise TooSoon(f"wakeAfter woke machine {m.id} less than 10 minutes ago")
        if blocked:
            raise blocked
        extra = {"wake_after_log": [now_ms, *m.wake_after_log][:2]} if wake_after else {}
        return replace(m, error=None, start_op_id=op_id, **extra)
    if m.power != "stopped":
        raise Busy(f"machine {m.id} is {m.power}")
    if wake_after and m.wake_after_log and now_ms - m.wake_after_log[0] < WAKE_AFTER_GAP_MS:
        raise TooSoon(f"wakeAfter woke machine {m.id} less than 10 minutes ago")
    if blocked:
        raise blocked
    extra = {"wake_after_log": [now_ms, *m.wake_after_log][:2]} if wake_after else {}
    return replace(m, power="starting", error=None, start_op_id=op_id, **extra)
