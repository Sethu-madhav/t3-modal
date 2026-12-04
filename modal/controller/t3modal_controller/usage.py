"""Spending: costs from Modal's per-tag stats, and an estimate for the hours they don't cover yet
(implementation.md §6.4 item 6, §6.5). Days and months are UTC, as Modal's stats are."""

from dataclasses import dataclass, field, replace
from datetime import datetime, timezone
from typing import Any

HOUR_MS = 3600_000
DAY_MS = 24 * HOUR_MS
NEW_MACHINE_USD_PER_HOUR = 0.10  # the estimate for a machine with too little history (§6.5)
AVERAGE_DAYS = 7  # the estimate uses the machine's average hourly cost over this many UTC days
MIN_AVERAGED_MS = HOUR_MS  # with less awake time than this in those days, a machine counts as new
SANDBOX_LIMIT_MS = DAY_MS  # Modal ends a sandbox this long after it starts (§9.2)
BILLING_READ_EVERY_MS = HOUR_MS  # GET /usage reads Modal's daily billing report at most this often
BILLING_READ_WAIT_S = 5  # GET /usage waits this long for a billing read, then answers controllerUsd: null


@dataclass(frozen=True)
class Usage:
    """What spending needs from a machine, or from the record a deleted machine leaves."""

    id: str
    name: str | None  # None for a tag that no machine or record held when its stats arrived
    cost_by_day: dict[str, float] = field(default_factory=dict)  # UTC day "YYYY-MM-DD" -> dollars
    runs: list[dict[str, Any]] = field(default_factory=list)
    deleted_at: int | None = None  # ms since epoch, None while the machine exists
    # The end of the last stats that reached cost_by_day, None before any did. The estimate counts
    # from here. It is the machine's own, so a run that wrote some machines and failed on others
    # leaves each machine's costs and estimate in step.
    stats_until: int | None = None

    def to_json(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "deletedAt": self.deleted_at,
            "costByDay": dict(self.cost_by_day),
            "statsUntil": self.stats_until,
            "runs": [dict(r) for r in self.runs],
        }

    @classmethod
    def from_json(cls, doc: dict[str, Any]) -> "Usage":
        return cls(
            id=doc["id"],
            name=doc.get("name"),
            cost_by_day=dict(doc.get("costByDay", {})),
            runs=[dict(r) for r in doc.get("runs", [])],
            deleted_at=doc.get("deletedAt"),
            stats_until=doc.get("statsUntil"),
        )


def day_key(ms: int) -> str:
    return datetime.fromtimestamp(ms / 1000, timezone.utc).strftime("%Y-%m-%d")


def day_start(ms: int) -> int:
    return ms - ms % DAY_MS


def hour_start(ms: int) -> int:
    return ms - ms % HOUR_MS


def month_start(ms: int) -> int:
    t = datetime.fromtimestamp(ms / 1000, timezone.utc)
    return int(datetime(t.year, t.month, 1, tzinfo=timezone.utc).timestamp() * 1000)


def kept_from(now_ms: int) -> int:
    """The start of the UTC month two months before now's. Costs, runs and records from before it
    are pruned (§6.2), so the two months before this one stay whole."""
    t = datetime.fromtimestamp(now_ms / 1000, timezone.utc)
    months = t.year * 12 + t.month - 1 - 2
    return int(datetime(months // 12, months % 12 + 1, 1, tzinfo=timezone.utc).timestamp() * 1000)


def pruned(u: Usage, *, keep_from_ms: int) -> Usage | None:
    """u without the costs and the ended runs from before keep_from_ms. None for the record of a
    machine deleted before then, which has nothing left to count."""
    first = day_key(keep_from_ms)
    cost_by_day = {d: usd for d, usd in u.cost_by_day.items() if d >= first}
    if u.deleted_at is not None and u.deleted_at < keep_from_ms and not cost_by_day:
        return None
    runs = [r for r in u.runs if r["end"] == 0 or r["end"] >= keep_from_ms]
    return replace(u, cost_by_day=cost_by_day, runs=runs)


def closed_runs(runs: list[dict[str, Any]], *, now_ms: int) -> list[dict[str, Any]]:
    """runs with the one still open, whose end is 0, ended at now_ms."""
    return [{**r, "end": now_ms} if r["end"] == 0 else r for r in runs]


def awake_ms(runs: list[dict[str, Any]], *, start: int, end: int, now_ms: int) -> int:
    """How long the runs were awake between start and end. A run still open lasts until now_ms, but
    no later than the next run's start, since a machine has one sandbox at a time, and no longer than
    SANDBOX_LIMIT_MS. So a run left open, by a sandbox Modal ended or by a state file from before
    runs ended, counts no more than it could have run."""
    ends = [*(r["start"] for r in runs[1:]), now_ms]
    return sum(max(0, min(r["end"] or now_ms, next_start, r["start"] + SANDBOX_LIMIT_MS, end) - max(r["start"], start)) for r, next_start in zip(runs, ends))


def hourly_rate(u: Usage, *, now_ms: int) -> float:
    """The machine's average cost per awake hour over the AVERAGE_DAYS UTC days through the end of
    its stats, or NEW_MACHINE_USD_PER_HOUR with less than MIN_AVERAGED_MS awake in them or no cost
    reported yet."""
    if u.stats_until is None:
        return NEW_MACHINE_USD_PER_HOUR
    window_start = day_start(u.stats_until - 1) - (AVERAGE_DAYS - 1) * DAY_MS
    awake = awake_ms(u.runs, start=window_start, end=u.stats_until, now_ms=now_ms)
    # costByDay gets a day's total and stats_until in the same write, so no day holds costs from
    # after stats_until, and the window ends there.
    first = day_key(window_start)
    cost = sum(usd for d, usd in u.cost_by_day.items() if d >= first)
    if awake < MIN_AVERAGED_MS or cost <= 0:  # Modal can list a sandbox before its cost
        return NEW_MACHINE_USD_PER_HOUR
    return cost / (awake / HOUR_MS)


def estimate(u: Usage, *, since_ms: int, now_ms: int) -> float:
    """Dollars for the machine's awake time from since_ms that its stats don't cover yet (§6.5)."""
    start = since_ms if u.stats_until is None else max(since_ms, u.stats_until)
    awake = awake_ms(u.runs, start=start, end=now_ms, now_ms=now_ms)
    return awake / HOUR_MS * hourly_rate(u, now_ms=now_ms)


def bill_by_day(rows: Any, app_name: str) -> dict[str, float]:
    """The app's dollars per UTC day from Modal's daily billing report rows. Rows match by the app's
    name, since a stopped app gets a new id at its next deploy. A start with no time zone is UTC, as
    the report's days are, whatever the container's local time zone is."""
    found: dict[str, float] = {}
    for row in rows:
        if row.description == app_name:
            start = row.interval_start
            start = start.replace(tzinfo=timezone.utc) if start.tzinfo is None else start.astimezone(timezone.utc)
            day = start.strftime("%Y-%m-%d")
            found[day] = found.get(day, 0.0) + float(row.cost)
    return found


def sandbox_usd_on(app_by_day: dict[str, float], usages: list[Usage]) -> float:
    """The sandboxes' costs, deleted machines' included, on the days the controller app was billed."""
    return sum(usd for u in usages for d, usd in u.cost_by_day.items() if d in app_by_day)


def controller_usd(app_by_day: dict[str, float], usages: list[Usage]) -> float:
    """The controller's own cost on the billed days: the controller app's bill, which includes its
    sandboxes, minus the sandboxes' costs on those days, and never below 0. The bill and the per-tag
    stats are separate reports, so they can disagree (§6.5)."""
    return max(0.0, sum(app_by_day.values()) - sandbox_usd_on(app_by_day, usages))
