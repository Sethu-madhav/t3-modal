"""Costs from Modal's per-tag stats, read by the timer once an hour, and GET /usage with an estimate
for the hours the stats don't cover yet (implementation.md §6.4 item 6, §6.5)."""

import pytest

from test_api import AUTH, a_running_machine
from test_power import wake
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
