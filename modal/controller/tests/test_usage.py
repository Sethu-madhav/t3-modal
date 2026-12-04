"""Costs from Modal's per-tag stats, read by the timer once an hour, and GET /usage with an estimate
for the hours the stats don't cover yet (implementation.md §6.4 item 6, §6.5)."""

import threading
import time
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from types import SimpleNamespace

import pytest
import t3modal_controller.controller as controller_module
from t3modal_controller.lease import StateLocked
from t3modal_controller.store import StateStore
from t3modal_controller.usage import bill_by_day

from test_api import AUTH, FakeVolume, a_running_machine
from test_power import sleep, wake
from test_timer import MINUTE, Controllers

HOUR = 60 * MINUTE
DAY = 24 * HOUR
NOV_19 = 1_763_510_400_000  # 2025-11-19T00:00:00Z
NOV_20 = NOV_19 + DAY


def usage(c, *, since_ms=NOV_19):
    r = c.client.get(f"/usage?since={since_ms // 1000}", headers=AUTH)
    assert r.status_code == 200, r.text
    return r.json()


def costs(u):
    return {m["id"]: m["costByDay"] for m in u["machines"]}


def test_the_first_hourly_run_puts_each_machines_stats_for_each_utc_day_in_its_costs(tmp_path):
    c = Controllers(tmp_path)
    c.now_ms = NOV_19 + 21 * HOUR
    a = a_running_machine(c.client)[0]
    b = a_running_machine(c.client)[0]
    c.cloud.bill(a, NOV_19 - 6 * DAY, 2.0)  # the first run reads the 7 UTC days before this hour's
    c.cloud.bill(a, NOV_19 - 7 * DAY + 23 * HOUR, 4.0)
    c.cloud.bill(a, NOV_19 + 22 * HOUR, 0.25)
    c.cloud.bill(a, NOV_20, 0.5)
    c.cloud.bill(b, NOV_20, 0.125)
    c.now_ms = NOV_20 + HOUR + 5 * MINUTE

    c.tick()

    assert costs(usage(c, since_ms=0)) == {a: {"2025-11-13": 2.0, "2025-11-19": 0.25, "2025-11-20": 0.5}, b: {"2025-11-20": 0.125}}


def test_a_second_run_within_the_same_hour_reads_no_stats(tmp_path):
    c = Controllers(tmp_path)
    c.now_ms = NOV_20 + HOUR + 5 * MINUTE
    c.tick()
    calls = len(c.cloud.cost_calls)
    c.now_ms = NOV_20 + 2 * HOUR - 1

    c.tick()

    assert len(c.cloud.cost_calls) == calls


def test_the_next_hours_run_reads_today_again_from_midnight_and_replaces_its_total(tmp_path):
    c = Controllers(tmp_path)
    c.now_ms = NOV_20 + 3 * HOUR
    m = a_running_machine(c.client)[0]
    c.cloud.bill(m, NOV_20 + 3 * HOUR, 0.5)
    c.now_ms = NOV_20 + 4 * HOUR + 5 * MINUTE
    c.tick()
    c.cloud.bill(m, NOV_20 + 4 * HOUR, 0.25)
    calls = len(c.cloud.cost_calls)
    c.now_ms = NOV_20 + 5 * HOUR + 5 * MINUTE

    c.tick()

    assert c.cloud.cost_calls[calls:] == [(NOV_20, NOV_20 + 5 * HOUR)]
    assert costs(usage(c)) == {m: {"2025-11-20": 0.75}}


def test_a_range_across_midnight_makes_one_stats_call_per_utc_day(tmp_path):
    c = Controllers(tmp_path)
    c.now_ms = NOV_19 + 22 * HOUR + 5 * MINUTE
    c.tick()
    calls = len(c.cloud.cost_calls)
    c.now_ms = NOV_20 + 3 * HOUR + 5 * MINUTE  # the timer missed 4 hours

    c.tick()

    assert c.cloud.cost_calls[calls:] == [(NOV_19, NOV_20), (NOV_20, NOV_20 + 3 * HOUR)]


def test_a_run_up_to_2_hours_after_midnight_reads_yesterday_again_so_late_stats_land(tmp_path):
    c = Controllers(tmp_path)
    c.now_ms = NOV_19 + 22 * HOUR
    m = a_running_machine(c.client)[0]
    c.cloud.bill(m, NOV_19 + 22 * HOUR, 0.5)
    c.now_ms = NOV_20 + 5 * MINUTE
    c.tick()
    c.cloud.bill(m, NOV_19 + 23 * HOUR, 0.25)  # reported after the run that covered it
    c.now_ms = NOV_20 + HOUR + 5 * MINUTE
    c.tick()
    calls = len(c.cloud.cost_calls)
    c.now_ms = NOV_20 + 2 * HOUR + 5 * MINUTE
    c.tick()
    assert c.cloud.cost_calls[calls:] == [(NOV_19, NOV_20), (NOV_20, NOV_20 + 2 * HOUR)]
    calls = len(c.cloud.cost_calls)
    c.now_ms = NOV_20 + 3 * HOUR + 5 * MINUTE

    c.tick()

    assert costs(usage(c)) == {m: {"2025-11-19": 0.75}}
    assert c.cloud.cost_calls[calls:] == [(NOV_20, NOV_20 + 3 * HOUR)]


def test_a_timer_more_than_7_days_behind_reads_only_the_last_7_days(tmp_path):
    c = Controllers(tmp_path)
    c.now_ms = NOV_20 + HOUR + 5 * MINUTE
    c.tick()
    calls = len(c.cloud.cost_calls)
    c.now_ms = NOV_20 + 10 * DAY + 5 * MINUTE

    c.tick()

    read = c.cloud.cost_calls[calls:]
    assert (read[0], read[-1], len(read)) == ((NOV_20 + 3 * DAY, NOV_20 + 4 * DAY), (NOV_20 + 9 * DAY, NOV_20 + 10 * DAY), 7)


def test_a_failed_stats_call_changes_no_costs_and_the_due_wakes_still_run(tmp_path):
    c = Controllers(tmp_path)
    c.now_ms = NOV_20
    m = c.a_sleeping_machine(next_due_at=NOV_20 + HOUR)
    c.cloud.bill(m, NOV_19 + 23 * HOUR, 0.5)
    c.cloud.costs_error = RuntimeError("stats are down")
    c.now_ms = NOV_20 + HOUR - MINUTE

    c.tick()

    assert costs(usage(c)) == {m: {}}
    assert c.machine(m)["power"] == "running"
    c.cloud.costs_error = None
    c.now_ms += MINUTE // 2  # the same hour, so only a run that failed reads the stats again
    c.tick()
    assert costs(usage(c)) == {m: {"2025-11-19": 0.5}}


def test_deleting_a_machine_keeps_its_costs_in_the_usage(tmp_path):
    c = Controllers(tmp_path)
    c.now_ms = NOV_20
    m = a_running_machine(c.client)[0]
    c.cloud.bill(m, NOV_20, 0.5)
    c.now_ms = NOV_20 + HOUR + 5 * MINUTE
    c.tick()

    assert c.client.delete(f"/machines/{m}", headers=AUTH).status_code == 200

    [deleted] = usage(c)["machines"]
    assert (deleted["id"], deleted["name"], deleted["deleted"], deleted["costByDay"]) == (m, "dev", True, {"2025-11-20": 0.5})


def test_stats_for_a_machine_deleted_since_the_last_run_land_in_its_record(tmp_path):
    c = Controllers(tmp_path)
    c.now_ms = NOV_20 + 5 * MINUTE
    m = a_running_machine(c.client)[0]
    c.tick()
    assert c.client.delete(f"/machines/{m}", headers=AUTH).status_code == 200
    c.cloud.bill(m, NOV_20, 0.5)
    c.now_ms = NOV_20 + HOUR + 5 * MINUTE

    c.tick()

    assert costs(usage(c)) == {m: {"2025-11-20": 0.5}}
    assert usage(c)["machines"][0]["name"] == "dev"


def test_stats_for_a_tag_no_machine_holds_land_in_a_record_with_no_name(tmp_path):
    c = Controllers(tmp_path)
    c.cloud.bill("m_gone", NOV_20, 0.5)
    c.now_ms = NOV_20 + HOUR + 5 * MINUTE

    c.tick()

    [unknown] = usage(c)["machines"]
    assert (unknown["id"], unknown["name"], unknown["deleted"], unknown["costByDay"]) == ("m_gone", None, True, {"2025-11-20": 0.5})


def test_stats_for_a_tag_that_is_not_a_machine_id_are_skipped_and_the_rest_land(tmp_path):
    c = Controllers(tmp_path)
    c.cloud.bill("../budget", NOV_20, 9.0)
    c.cloud.bill("m_ok", NOV_20, 0.5)
    c.now_ms = NOV_20 + HOUR + 5 * MINUTE

    c.tick()

    assert costs(usage(c)) == {"m_ok": {"2025-11-20": 0.5}}
    assert sorted(p.name for p in tmp_path.rglob("*.json")) == ["m_ok.json", "usage.json"]


AUG_31 = NOV_19 - 80 * DAY  # 2025-08-31T00:00:00Z. In November, costs from September on are kept


def test_costs_from_before_the_month_two_months_back_are_pruned(tmp_path):
    c = Controllers(tmp_path)
    c.now_ms = AUG_31 + 22 * HOUR
    m = a_running_machine(c.client)[0]
    c.cloud.bill(m, AUG_31 + 22 * HOUR, 0.5)
    c.cloud.bill(m, AUG_31 + DAY, 0.25)
    c.now_ms = AUG_31 + DAY + HOUR + 5 * MINUTE
    c.tick()
    assert costs(usage(c, since_ms=0)) == {m: {"2025-08-31": 0.5, "2025-09-01": 0.25}}
    c.now_ms = NOV_20 + HOUR + 5 * MINUTE

    c.tick()

    assert costs(usage(c, since_ms=0)) == {m: {"2025-09-01": 0.25}}


def test_the_record_of_a_machine_deleted_before_the_month_two_months_back_is_dropped(tmp_path):
    c = Controllers(tmp_path)
    c.now_ms = AUG_31 + 22 * HOUR
    old = a_running_machine(c.client)[0]
    kept = a_running_machine(c.client)[0]
    c.cloud.bill(old, AUG_31 + 22 * HOUR, 0.5)
    c.now_ms = AUG_31 + 23 * HOUR + 5 * MINUTE
    c.tick()
    assert c.client.delete(f"/machines/{old}", headers=AUTH).status_code == 200
    c.now_ms = AUG_31 + DAY
    assert c.client.delete(f"/machines/{kept}", headers=AUTH).status_code == 200
    c.now_ms = NOV_20 + HOUR + 5 * MINUTE

    c.tick()

    assert [m["id"] for m in usage(c, since_ms=0)["machines"]] == [kept]


def machine_usage(u, machine_id):
    [found] = [m for m in u["machines"] if m["id"] == machine_id]
    return found


def a_machine_awake_10_hours_on_nov_19_for_2_dollars(c):
    """Awake from 00:00 to 10:00 on Nov 19, then asleep, with its stats read at 00:05 on Nov 20."""
    c.now_ms = NOV_19
    m = a_running_machine(c.client)[0]
    c.now_ms = NOV_19 + 10 * HOUR
    c.sleeps(m, next_due_at=None)
    for h in range(10):
        c.cloud.bill(m, NOV_19 + h * HOUR, 0.2)
    c.now_ms = NOV_20 + 5 * MINUTE
    c.tick()
    return m


def test_awake_time_since_the_last_stats_is_estimated_at_the_machines_7_day_average(tmp_path):
    c = Controllers(tmp_path)
    m = a_machine_awake_10_hours_on_nov_19_for_2_dollars(c)
    assert wake(c.client, m).status_code == 202
    c.now_ms = NOV_20 + 35 * MINUTE  # awake 30 minutes since the stats ended, at $0.20 an hour

    u = usage(c)

    assert u["statsUntil"] == NOV_20
    found = machine_usage(u, m)
    assert (found["reportedUsd"], found["estimatedUsd"]) == (pytest.approx(2.0), pytest.approx(0.1))
    assert u["totalUsd"] == pytest.approx(2.1)


@pytest.mark.parametrize("awake_minutes, rate", [(59, 0.10), (60, 0.60)])
def test_a_machine_awake_under_1_hour_in_the_last_7_days_is_estimated_at_10_cents_an_hour(tmp_path, awake_minutes, rate):
    c = Controllers(tmp_path)
    c.now_ms = NOV_19
    m = a_running_machine(c.client)[0]
    c.now_ms = NOV_19 + awake_minutes * MINUTE
    c.sleeps(m, next_due_at=None)
    c.cloud.bill(m, NOV_19, awake_minutes / 100)  # $0.60 an hour while awake
    c.now_ms = NOV_20 + 5 * MINUTE
    c.tick()
    assert wake(c.client, m).status_code == 202
    c.now_ms = NOV_20 + 35 * MINUTE

    assert machine_usage(usage(c), m)["estimatedUsd"] == pytest.approx(0.5 * rate)


def test_a_machine_with_no_stats_read_yet_is_estimated_at_10_cents_an_hour(tmp_path):
    c = Controllers(tmp_path)
    c.now_ms = NOV_20
    m = a_running_machine(c.client)[0]
    c.now_ms = NOV_20 + 3 * HOUR

    u = usage(c, since_ms=NOV_20)

    assert u["statsUntil"] is None
    assert machine_usage(u, m)["estimatedUsd"] == pytest.approx(0.3)


def sleeps(c, m):
    c.sleeps(m, next_due_at=None)


def terminates(c, m):
    assert c.client.post(f"/machines/{m}/terminate", headers=AUTH).status_code == 200


def deletes(c, m):
    assert c.client.delete(f"/machines/{m}", headers=AUTH).status_code == 200


@pytest.mark.parametrize("end", [sleeps, terminates, deletes])
def test_a_machines_estimate_stops_growing_when_its_sandbox_ends(tmp_path, end):
    c = Controllers(tmp_path)
    c.now_ms = NOV_20
    m = a_running_machine(c.client)[0]
    c.now_ms = NOV_20 + HOUR
    end(c, m)
    c.now_ms = NOV_20 + 3 * HOUR

    assert machine_usage(usage(c, since_ms=NOV_20), m)["estimatedUsd"] == pytest.approx(0.1)


def test_runs_that_ended_before_the_month_two_months_back_are_pruned(tmp_path):
    c = Controllers(tmp_path)
    c.now_ms = AUG_31 + 22 * HOUR
    m = a_running_machine(c.client)[0]
    c.now_ms = AUG_31 + DAY - 1
    sleeps(c, m)
    assert wake(c.client, m).status_code == 202
    c.now_ms = AUG_31 + DAY
    sleeps(c, m)
    assert wake(c.client, m).status_code == 202  # a run still open is kept however old
    c.now_ms = NOV_20 + HOUR + 5 * MINUTE

    c.tick()

    assert [r["end"] for r in c.store.get(m).runs] == [AUG_31 + DAY, 0]


def test_once_the_stats_for_an_hour_arrive_they_replace_its_estimate(tmp_path):
    c = Controllers(tmp_path)
    c.now_ms = NOV_20
    m = a_running_machine(c.client)[0]
    c.now_ms = NOV_20 + 5 * MINUTE
    c.tick()
    c.now_ms = NOV_20 + HOUR + 30 * MINUTE
    assert machine_usage(usage(c), m)["estimatedUsd"] == pytest.approx(0.15)  # 1.5 hours at $0.10
    c.cloud.bill(m, NOV_20, 0.4)

    c.tick()

    found = machine_usage(usage(c), m)
    assert (found["reportedUsd"], found["estimatedUsd"]) == (pytest.approx(0.4), pytest.approx(0.2))  # 30 minutes at $0.40


OCT_31 = NOV_19 - 19 * DAY  # 2025-10-31T00:00:00Z
NOV_1 = OCT_31 + DAY


def test_usage_covers_the_utc_month_and_its_deleted_machines_but_not_machines_deleted_before_it(tmp_path):
    c = Controllers(tmp_path)
    c.now_ms = OCT_31
    before = a_running_machine(c.client)[0]
    at_start = a_running_machine(c.client)[0]
    during = a_running_machine(c.client)[0]
    kept = a_running_machine(c.client)[0]
    c.cloud.bill(before, OCT_31, 0.5)
    c.cloud.bill(during, OCT_31, 0.25)
    c.cloud.bill(during, NOV_1, 0.125)
    c.now_ms = OCT_31 + HOUR
    deletes(c, before)
    c.now_ms = NOV_1
    deletes(c, at_start)
    c.now_ms = NOV_1 + HOUR
    deletes(c, during)
    sleeps(c, kept)
    c.now_ms = NOV_1 + 2 * HOUR + 5 * MINUTE
    c.tick()
    c.now_ms = NOV_20

    r = c.client.get("/usage", headers=AUTH)

    assert r.status_code == 200
    assert {m["id"]: m["costByDay"] for m in r.json()["machines"]} == {at_start: {}, during: {"2025-11-01": 0.125}, kept: {}}
    # Costs count by UTC day, so a machine deleted before a since in the middle of a day it cost
    # something on still appears.
    assert before in costs(usage(c, since_ms=OCT_31 + 12 * HOUR))


def test_the_7_day_average_covers_the_7_utc_days_through_the_last_hour_the_stats_cover(tmp_path):
    c = Controllers(tmp_path)
    nov_12, nov_13 = NOV_19 - 7 * DAY, NOV_19 - 6 * DAY
    c.now_ms = nov_12
    m = a_running_machine(c.client)[0]
    c.now_ms = nov_12 + HOUR
    sleeps(c, m)
    c.now_ms = nov_13
    assert wake(c.client, m).status_code == 202
    c.now_ms = nov_13 + HOUR
    sleeps(c, m)
    c.cloud.bill(m, nov_12, 5.0)  # a day too early to count
    c.cloud.bill(m, nov_13, 0.6)
    c.now_ms = nov_13 + HOUR + 5 * MINUTE
    c.tick()
    c.now_ms = NOV_20 + 5 * MINUTE
    c.tick()  # the stats now end at midnight, so the 7 days are Nov 13 to 19
    assert wake(c.client, m).status_code == 202
    c.now_ms = NOV_20 + 35 * MINUTE

    assert machine_usage(usage(c), m)["estimatedUsd"] == pytest.approx(0.3)  # 30 minutes at $0.60


def test_the_estimate_counts_only_awake_time_from_since(tmp_path):
    c = Controllers(tmp_path)
    c.now_ms = NOV_20
    m = a_running_machine(c.client)[0]
    c.now_ms = NOV_20 + 5 * MINUTE
    c.tick()
    c.now_ms = NOV_20 + 3 * HOUR

    assert machine_usage(usage(c, since_ms=NOV_20 + HOUR), m)["estimatedUsd"] == pytest.approx(0.2)  # 2 hours at $0.10


def test_a_record_with_no_name_keeps_its_recent_costs_after_its_first_ones_are_pruned(tmp_path):
    c = Controllers(tmp_path)
    c.cloud.bill("m_gone", AUG_31 + 22 * HOUR, 0.5)
    c.now_ms = AUG_31 + 23 * HOUR + 5 * MINUTE
    c.tick()
    c.cloud.bill("m_gone", NOV_19, 0.25)
    c.now_ms = NOV_20 + 5 * MINUTE

    c.tick()

    assert costs(usage(c, since_ms=0)) == {"m_gone": {"2025-11-19": 0.25}}


class StoreWithARunBetween(StateStore):
    """Once armed, its next read of every usage lets another timer run start and finish before it
    returns, as a run in another container would while this one still has its writes to make."""

    between = None

    def usages(self):
        found = super().usages()
        between, self.between = self.between, None
        if between:
            between()
        return found


def another_timer_run_during_the_next(c, *, now_ms):
    """Another container's timer, sharing c's state, runs whole at now_ms during c's next run."""
    other = Controllers(c.tmp_path, cloud=c.cloud, ops=c.ops, store=StateStore(c.tmp_path, FakeVolume()))
    other.now_ms = now_ms
    c.store.between = other.tick


def test_a_run_that_writes_after_a_later_overlapping_run_keeps_the_later_totals_and_stats_end(tmp_path):
    c = Controllers(tmp_path, store=StoreWithARunBetween(tmp_path, FakeVolume()))
    c.now_ms = NOV_20
    m = a_running_machine(c.client)[0]
    c.cloud.bill(m, NOV_20, 0.5)
    c.cloud.bill(m, NOV_20 + HOUR, 0.25)  # read only by the later run, which reaches this hour
    c.now_ms = NOV_20 + HOUR + 5 * MINUTE
    another_timer_run_during_the_next(c, now_ms=NOV_20 + 2 * HOUR + 5 * MINUTE)

    c.tick()

    c.now_ms = NOV_20 + 2 * HOUR + 5 * MINUTE
    u = usage(c)
    assert (u["statsUntil"], costs(u)) == (NOV_20 + 2 * HOUR, {m: {"2025-11-20": 0.75}})
    assert machine_usage(u, m)["estimatedUsd"] == pytest.approx(5 / 60 * 0.375)  # 5 minutes at $0.75 over 2 hours


def test_a_run_that_overlaps_one_that_dropped_a_record_does_not_bring_it_back(tmp_path):
    c = Controllers(tmp_path, store=StoreWithARunBetween(tmp_path, FakeVolume()))
    c.now_ms = AUG_31
    old = a_running_machine(c.client)[0]
    deletes(c, old)
    c.now_ms = NOV_20 + HOUR + 5 * MINUTE
    another_timer_run_during_the_next(c, now_ms=c.now_ms)

    c.tick()

    assert usage(c, since_ms=0)["machines"] == []
    assert sorted(p.name for p in tmp_path.rglob("*.json")) == ["usage.json"]


class StoreWithUsageLockedFor(StateStore):
    """A store whose cost writes to one machine find its lease held for the whole wait."""

    locked: str | None = None

    def update_usage(self, machine_id, change, **kwargs):
        if machine_id == self.locked:
            raise StateLocked(f"another writer held the lease on {machine_id}")
        return super().update_usage(machine_id, change, **kwargs)


def test_a_machine_whose_costs_cannot_be_written_keeps_its_estimate_and_the_others_get_theirs(tmp_path, capsys):
    c = Controllers(tmp_path, store=StoreWithUsageLockedFor(tmp_path, FakeVolume()))
    c.now_ms = NOV_20
    first, second = sorted(a_running_machine(c.client)[0] for _ in range(2))
    for m in (first, second):
        c.cloud.bill(m, NOV_20, 0.4)
        c.cloud.bill(m, NOV_20 + HOUR, 0.4)
    c.now_ms = NOV_20 + HOUR + 5 * MINUTE
    c.tick()
    c.store.locked = first
    c.now_ms = NOV_20 + 2 * HOUR + 5 * MINUTE

    c.tick()

    assert "StateLocked" in capsys.readouterr().err
    c.now_ms = NOV_20 + 2 * HOUR + 30 * MINUTE
    u = usage(c)
    assert u["statsUntil"] == NOV_20 + HOUR  # so the next run reads these stats again
    locked, written = machine_usage(u, first), machine_usage(u, second)
    # Each counts its 2.5 awake hours at $0.40 once, from its own stats or the estimate.
    assert (locked["reportedUsd"], locked["estimatedUsd"]) == (pytest.approx(0.4), pytest.approx(0.6))
    assert (written["reportedUsd"], written["estimatedUsd"]) == (pytest.approx(0.8), pytest.approx(0.2))
    c.store.locked = None
    c.tick()
    u = usage(c)
    assert (u["statsUntil"], costs(u)) == (NOV_20 + 2 * HOUR, {first: {"2025-11-20": 0.8}, second: {"2025-11-20": 0.8}})


def test_a_machine_whose_stats_show_no_cost_yet_is_estimated_at_10_cents_an_hour(tmp_path):
    c = Controllers(tmp_path)
    c.now_ms = NOV_20
    m = a_running_machine(c.client)[0]
    c.cloud.bill(m, NOV_20, 0.0)
    c.cloud.bill(m, NOV_20 + HOUR, 0.0)  # Modal reported the hours before their costs
    c.now_ms = NOV_20 + 2 * HOUR + 5 * MINUTE
    c.tick()
    c.now_ms = NOV_20 + 2 * HOUR + 30 * MINUTE

    assert machine_usage(usage(c), m)["estimatedUsd"] == pytest.approx(0.05)


def test_a_record_with_costs_and_no_awake_time_has_no_estimate(tmp_path):
    c = Controllers(tmp_path)
    c.cloud.bill("m_gone", NOV_20, 0.5)
    c.now_ms = NOV_20 + HOUR + 5 * MINUTE
    c.tick()

    found = machine_usage(usage(c), "m_gone")
    assert (found["reportedUsd"], found["estimatedUsd"]) == (0.5, 0)


def test_a_sandbox_still_open_after_24_hours_counts_24_hours_since_modal_ends_it_then(tmp_path):
    c = Controllers(tmp_path)
    c.now_ms = NOV_19
    m = a_running_machine(c.client)[0]
    c.now_ms = NOV_20 + 10 * HOUR

    assert machine_usage(usage(c), m)["estimatedUsd"] == pytest.approx(2.4)


def test_runs_left_open_before_runs_ended_count_until_the_next_run_and_the_last_until_the_sleep(tmp_path):
    c = Controllers(tmp_path)
    c.now_ms = NOV_20
    m = a_running_machine(c.client)[0]
    c.now_ms = NOV_20 + 6 * HOUR
    sleeps(c, m)
    # A state file from before runs ended at sleep holds every run open.
    c.store.update(m, lambda current: replace(current, runs=[{"start": NOV_20, "end": 0}, {"start": NOV_20 + 5 * HOUR, "end": 0}]))
    c.now_ms = NOV_20 + 10 * HOUR

    assert machine_usage(usage(c), m)["estimatedUsd"] == pytest.approx(0.6)  # 5 hours and 1 hour at $0.10


def test_usage_across_midnight_into_a_new_month_counts_each_hour_once_before_and_after_the_midnight_run(tmp_path):
    c = Controllers(tmp_path)
    c.now_ms = OCT_31 + 22 * HOUR
    m = a_running_machine(c.client)[0]
    c.cloud.bill(m, OCT_31 + 22 * HOUR, 0.4)
    c.now_ms = OCT_31 + 23 * HOUR + 5 * MINUTE
    c.tick()
    c.cloud.bill(m, OCT_31 + 23 * HOUR, 0.4)
    c.now_ms = NOV_1 + 30 * MINUTE  # the timer runs late after midnight

    october, november = machine_usage(usage(c, since_ms=OCT_31), m), machine_usage(usage(c, since_ms=NOV_1), m)
    assert (october["reportedUsd"], october["estimatedUsd"]) == (pytest.approx(0.4), pytest.approx(0.6))
    assert (november["reportedUsd"], november["estimatedUsd"]) == (0, pytest.approx(0.2))
    c.now_ms = NOV_1 + 35 * MINUTE
    c.tick()

    october, november = machine_usage(usage(c, since_ms=OCT_31), m), machine_usage(c.client.get("/usage", headers=AUTH).json(), m)
    assert (october["costByDay"], october["estimatedUsd"]) == ({"2025-10-31": 0.8}, pytest.approx(35 / 60 * 0.4))
    assert (november["reportedUsd"], november["estimatedUsd"]) == (0, pytest.approx(35 / 60 * 0.4))


@pytest.mark.parametrize("since, status", [(-1, 400), (0, 200), (253_402_300_799, 200), (253_402_300_800, 400)])
def test_a_since_outside_the_times_a_utc_day_can_name_is_refused(tmp_path, since, status):
    c = Controllers(tmp_path)

    r = c.client.get(f"/usage?since={since}", headers=AUTH)

    assert r.status_code == status
    if status == 400:
        assert r.json()["error"] == "invalid_since"


def test_a_deleted_machine_is_estimated_only_for_the_awake_time_after_its_stats(tmp_path):
    c = Controllers(tmp_path)
    c.now_ms = NOV_20
    m = a_running_machine(c.client)[0]
    c.cloud.bill(m, NOV_20, 0.4)
    c.now_ms = NOV_20 + HOUR + 5 * MINUTE
    c.tick()
    c.now_ms = NOV_20 + HOUR + 30 * MINUTE
    deletes(c, m)
    c.now_ms = NOV_20 + 2 * HOUR

    found = machine_usage(usage(c), m)
    assert (found["reportedUsd"], found["estimatedUsd"]) == (pytest.approx(0.4), pytest.approx(0.2))  # 30 minutes at $0.40


def test_a_machine_whose_sleep_is_saving_its_disk_counts_as_awake(tmp_path):
    c = Controllers(tmp_path)
    c.now_ms = NOV_20
    m, secret, _, _ = a_running_machine(c.client)
    c.now_ms = NOV_20 + HOUR
    sleeps(c, m)
    c.now_ms = NOV_20 + 2 * HOUR
    assert wake(c.client, m).status_code == 202
    c.now_ms = NOV_20 + 3 * HOUR
    held = c.held()
    assert sleep(held.client, m, secret, c.machine(m)["sandboxId"], now_ms=c.now_ms).status_code == 202
    c.now_ms = NOV_20 + 3 * HOUR + 12 * MINUTE

    assert c.machine(m)["power"] == "stopping"
    assert machine_usage(usage(c), m)["estimatedUsd"] == pytest.approx(0.22)  # 1 hour and 1.2 hours at $0.10


def test_the_controllers_cost_is_its_billed_days_minus_its_sandboxes_costs_on_those_days(tmp_path):
    c = Controllers(tmp_path)
    c.now_ms = NOV_19 + 5 * HOUR
    m = a_running_machine(c.client)[0]
    c.cloud.bill(m, NOV_19 + 5 * HOUR, 0.5)
    c.cloud.bill(m, NOV_20 + HOUR, 0.25)  # today's, which the daily report doesn't cover yet
    c.cloud.app_billed = {"2025-11-18": 9.0, "2025-11-19": 0.875}
    c.now_ms = NOV_20 + 2 * HOUR + 5 * MINUTE
    c.tick()

    u = usage(c)

    assert u["controllerUsd"] == pytest.approx(0.375)
    assert c.cloud.billing_calls == [(NOV_19, NOV_20 + 2 * HOUR + 5 * MINUTE)]


@pytest.mark.parametrize("error", [RuntimeError("billing is down"), TimeoutError()])
def test_a_failed_billing_read_gives_no_controller_cost_and_the_rest_of_the_usage(tmp_path, error, capsys):
    c = Controllers(tmp_path)
    c.now_ms = NOV_19 + 5 * HOUR
    m = a_running_machine(c.client)[0]
    c.cloud.bill(m, NOV_19 + 5 * HOUR, 0.5)
    c.now_ms = NOV_20 + 2 * HOUR + 5 * MINUTE
    c.tick()
    c.cloud.billing_error = error
    capsys.readouterr()

    u = usage(c)

    assert u["controllerUsd"] is None
    assert costs(u) == {m: {"2025-11-19": 0.5}}
    assert type(error).__name__ in capsys.readouterr().err


def test_usage_over_more_than_31_days_gives_no_controller_cost(tmp_path):
    c = Controllers(tmp_path)
    c.now_ms = NOV_20

    assert usage(c, since_ms=NOV_20 - 32 * DAY)["controllerUsd"] is None


def test_no_controller_cost_before_the_billing_report_has_a_row_for_the_controller(tmp_path):
    c = Controllers(tmp_path)
    c.now_ms = NOV_19 + 5 * HOUR
    m = a_running_machine(c.client)[0]
    c.cloud.bill(m, NOV_19 + 5 * HOUR, 0.5)
    c.now_ms = NOV_20 + 2 * HOUR + 5 * MINUTE
    c.tick()

    assert usage(c)["controllerUsd"] is None


def test_the_controllers_cost_is_never_negative_when_its_sandboxes_cost_more_than_its_bill(tmp_path):
    c = Controllers(tmp_path)
    c.now_ms = NOV_19 + 5 * HOUR
    m = a_running_machine(c.client)[0]
    c.cloud.bill(m, NOV_19 + 5 * HOUR, 0.5)
    c.cloud.app_billed = {"2025-11-19": 0.25}  # Modal's bill and its stats can disagree
    c.now_ms = NOV_20 + 2 * HOUR + 5 * MINUTE
    c.tick()

    assert usage(c)["controllerUsd"] == 0


def test_the_billing_report_is_read_at_most_once_an_hour_for_the_same_day(tmp_path):
    c = Controllers(tmp_path)
    c.now_ms = NOV_20 + 2 * HOUR
    c.cloud.app_billed = {"2025-11-19": 0.5}
    assert usage(c)["controllerUsd"] == 0.5
    c.cloud.app_billed = {"2025-11-19": 0.75}

    c.now_ms += HOUR - 1
    assert usage(c)["controllerUsd"] == 0.5
    assert usage(c, since_ms=NOV_20)["controllerUsd"] is None  # another day is another read
    c.now_ms += 1
    assert usage(c)["controllerUsd"] == 0.75

    assert c.cloud.billing_calls == [(NOV_19, NOV_20 + 2 * HOUR), (NOV_20, NOV_20 + 3 * HOUR - 1), (NOV_19, NOV_20 + 3 * HOUR)]


def test_a_failed_billing_read_waits_an_hour_before_the_next_try(tmp_path):
    c = Controllers(tmp_path)
    c.now_ms = NOV_20 + 2 * HOUR
    c.cloud.billing_error = RuntimeError("billing is down")
    assert usage(c)["controllerUsd"] is None
    c.cloud.billing_error = None
    c.cloud.app_billed = {"2025-11-19": 0.5}

    c.now_ms += HOUR - 1
    assert usage(c)["controllerUsd"] is None
    c.now_ms += 1
    assert usage(c)["controllerUsd"] == 0.5
    assert len(c.cloud.billing_calls) == 2


def test_a_failed_billing_read_logs_only_the_errors_type(tmp_path, capsys):
    c = Controllers(tmp_path)
    c.now_ms = NOV_20 + 2 * HOUR
    c.cloud.billing_error = RuntimeError("a message that might name an id")
    capsys.readouterr()

    assert usage(c)["controllerUsd"] is None

    out = capsys.readouterr()
    assert "RuntimeError" in out.err
    assert "Traceback" not in out.err + out.out
    assert "might name an id" not in out.err + out.out


def test_each_billing_read_logs_the_bill_and_the_sandbox_costs_it_subtracts_as_rounded_dollars(tmp_path, capsys):
    c = Controllers(tmp_path)
    c.now_ms = NOV_19 + 5 * HOUR
    m = a_running_machine(c.client)[0]
    c.cloud.bill(m, NOV_19 + 5 * HOUR, 0.5)
    c.cloud.app_billed = {"2025-11-18": 9.0, "2025-11-19": 0.875}
    c.now_ms = NOV_20 + 2 * HOUR
    c.tick()
    capsys.readouterr()

    usage(c)
    usage(c)  # a cached answer reads nothing, so it logs nothing

    out = capsys.readouterr()
    lines = [line for line in (out.out + out.err).splitlines() if "$" in line]
    assert len(lines) == 1, lines
    assert "$0.88" in lines[0] and "$0.50" in lines[0]
    assert m not in lines[0]


def test_a_deleted_machines_sandbox_cost_is_subtracted_from_the_controllers_bill(tmp_path):
    c = Controllers(tmp_path)
    c.now_ms = NOV_19 + 5 * HOUR
    m = a_running_machine(c.client)[0]
    c.cloud.bill(m, NOV_19 + 5 * HOUR, 0.5)
    c.now_ms = NOV_19 + 7 * HOUR
    deletes(c, m)
    c.cloud.app_billed = {"2025-11-19": 0.875}
    c.now_ms = NOV_20 + 2 * HOUR
    c.tick()

    u = usage(c)

    assert machine_usage(u, m)["deleted"] is True
    assert u["controllerUsd"] == pytest.approx(0.375)


def test_the_controllers_cost_counts_in_neither_the_total_nor_the_budgets_spending(tmp_path):
    c = Controllers(tmp_path)
    c.now_ms = NOV_19 + 5 * HOUR
    m = a_running_machine(c.client)[0]
    c.cloud.bill(m, NOV_19 + 5 * HOUR, 0.5)
    c.cloud.app_billed = {"2025-11-19": 7.5}
    c.now_ms = NOV_20 + 2 * HOUR
    c.tick()

    u = c.client.get("/usage", headers=AUTH).json()

    assert u["controllerUsd"] == pytest.approx(7.0)
    assert u["totalUsd"] < 7.0
    assert c.client.get("/budget", headers=AUTH).json()["spentUsd"] == pytest.approx(u["totalUsd"])


def in_thread(fn):
    result = {}
    t = threading.Thread(target=lambda: result.setdefault("value", fn()))
    t.start()
    return t, result


def test_a_usage_during_a_billing_read_answers_at_once_and_starts_no_second_read(tmp_path):
    c = Controllers(tmp_path)
    c.now_ms = NOV_20 + 2 * HOUR
    c.cloud.app_billed = {"2025-11-19": 0.5}
    c.cloud.billing_gate = threading.Event()
    first, first_result = in_thread(lambda: c.controller.usage(since_ms=NOV_19))
    assert c.cloud.billing_started.wait(5)

    started = time.monotonic()
    second = c.controller.usage(since_ms=NOV_19)
    took = time.monotonic() - started

    assert second["controllerUsd"] is None
    assert took < 1
    c.cloud.billing_gate.set()
    first.join(10)
    assert first_result["value"]["controllerUsd"] == 0.5
    assert c.controller.usage(since_ms=NOV_19)["controllerUsd"] == 0.5
    assert len(c.cloud.billing_calls) == 1


def test_a_usage_during_a_billing_read_uses_the_previous_bill_for_the_same_day(tmp_path):
    c = Controllers(tmp_path)
    c.now_ms = NOV_20 + 2 * HOUR
    c.cloud.app_billed = {"2025-11-19": 0.5}
    assert c.controller.usage(since_ms=NOV_19)["controllerUsd"] == 0.5
    c.now_ms += HOUR
    c.cloud.app_billed = {"2025-11-19": 0.75}
    c.cloud.billing_gate = threading.Event()
    first, _ = in_thread(lambda: c.controller.usage(since_ms=NOV_19))
    assert c.cloud.billing_started.wait(5)

    assert c.controller.usage(since_ms=NOV_19)["controllerUsd"] == 0.5
    assert c.controller.usage(since_ms=NOV_20)["controllerUsd"] is None  # another day's bill isn't this one

    c.cloud.billing_gate.set()
    first.join(10)
    assert len(c.cloud.billing_calls) == 2


def test_a_billing_read_slower_than_the_wait_answers_null_and_its_late_result_fills_the_cache(tmp_path, monkeypatch):
    monkeypatch.setattr(controller_module, "BILLING_READ_WAIT_S", 0.2)
    c = Controllers(tmp_path)
    c.now_ms = NOV_20 + 2 * HOUR
    c.cloud.app_billed = {"2025-11-19": 0.5}
    c.cloud.billing_gate = threading.Event()

    started = time.monotonic()
    assert c.controller.usage(since_ms=NOV_19)["controllerUsd"] is None
    assert time.monotonic() - started < 2

    c.cloud.billing_gate.set()
    deadline = time.monotonic() + 5
    while c.controller.usage(since_ms=NOV_19)["controllerUsd"] is None and time.monotonic() < deadline:
        time.sleep(0.01)
    assert c.controller.usage(since_ms=NOV_19)["controllerUsd"] == 0.5
    assert len(c.cloud.billing_calls) == 1


def test_the_wait_for_a_billing_read_is_5_seconds():
    assert controller_module.BILLING_READ_WAIT_S == 5


def report_row(description, interval_start, cost):
    return SimpleNamespace(object_id="ap-x", description=description, interval_start=interval_start, cost=Decimal(cost))


def test_the_bill_counts_only_the_rows_named_for_the_app_and_takes_a_naive_start_as_utc(monkeypatch):
    monkeypatch.setenv("TZ", "Asia/Kolkata")  # 5:30 ahead, so a naive start read as local time lands on the day before
    time.tzset()
    try:
        rows = [
            report_row("t3modal-controller", datetime(2025, 11, 19, 0, 0), "0.25"),
            report_row("t3modal-controller", datetime(2025, 11, 19, 0, 0, tzinfo=timezone.utc), "0.5"),
            report_row("t3modal-controller-it", datetime(2025, 11, 19, 0, 0), "4"),
            report_row("t3modal-controller", datetime(2025, 11, 20, 1, 0, tzinfo=timezone(timedelta(hours=2))), "0.125"),
        ]

        assert bill_by_day(rows, "t3modal-controller") == {"2025-11-19": 0.875}
        assert bill_by_day(rows, "t3modal-controller-it") == {"2025-11-19": 4.0}
    finally:
        monkeypatch.undo()
        time.tzset()


def test_a_fast_billing_read_answers_without_waiting_out_the_limit(tmp_path):
    c = Controllers(tmp_path)
    c.now_ms = NOV_20 + 2 * HOUR
    c.cloud.app_billed = {"2025-11-19": 0.5}

    started = time.monotonic()
    assert c.controller.usage(since_ms=NOV_19)["controllerUsd"] == 0.5
    assert time.monotonic() - started < 1
