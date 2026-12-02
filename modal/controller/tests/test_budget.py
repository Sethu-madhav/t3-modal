"""The monthly budget: GET and PUT /budget, and the block on new wakes and creates once the UTC
month's spending reaches it (implementation.md §6.5)."""

import json

import pytest

from test_api import AUTH, NOW_MS, create, signed_headers
from test_power import wake
from test_timer import MINUTE, Controllers

HOUR = 60 * MINUTE
DAY = 24 * HOUR
NOV_20 = NOW_MS - NOW_MS % DAY  # NOW_MS is 2025-11-20T00:53:20Z
DEC_1 = NOV_20 + 11 * DAY


def budget(c):
    r = c.client.get("/budget", headers=AUTH)
    assert r.status_code == 200, r.text
    return r.json()


def set_budget(c, usd):
    r = c.client.put("/budget", json={"monthlyUsd": usd}, headers=AUTH)
    assert r.status_code == 200, r.text
    return r.json()


def spent(c, usd):
    """The month's stats report usd for a machine deleted before this change, read by the timer."""
    c.cloud.bill("m_gone", NOV_20 - HOUR, usd)
    c.tick()


def a_stopped_machine(c):
    return c.a_sleeping_machine(next_due_at=None)


def refused(r):
    return (r.status_code, r.json()["error"]) == (402, "budget_exceeded")


def test_the_budget_is_20_dollars_until_set_and_reports_the_months_spending(tmp_path):
    c = Controllers(tmp_path)
    assert budget(c) == {"monthlyUsd": 20, "spentUsd": 0, "blockedAt": None}
    c.now_ms = NOV_20 + 10 * MINUTE
    running = create(c.client).json()["id"]
    spent(c, 1.5)
    c.now_ms = NOV_20 + 40 * MINUTE  # 30 minutes awake, at $0.10 an hour

    assert budget(c)["spentUsd"] == pytest.approx(1.55)
    assert budget(c)["spentUsd"] == pytest.approx(c.client.get("/usage", headers=AUTH).json()["totalUsd"])
    assert c.machine(running)["power"] == "running"


def test_put_budget_sets_the_monthly_amount(tmp_path):
    c = Controllers(tmp_path)

    assert set_budget(c, 7.5)["monthlyUsd"] == 7.5

    assert budget(c)["monthlyUsd"] == 7.5
    assert set_budget(c, 0)["monthlyUsd"] == 0


@pytest.mark.parametrize("body", [{"monthlyUsd": -1}, {"monthlyUsd": "5"}, {"monthlyUsd": True}, {"monthlyUsd": None}, {}, [5], '{"monthlyUsd": 1e400}'])
def test_a_budget_that_is_negative_or_not_a_number_is_refused(tmp_path, body):
    c = Controllers(tmp_path)
    content = body if isinstance(body, str) else json.dumps(body)

    r = c.client.put("/budget", content=content, headers={**AUTH, "Content-Type": "application/json"})

    assert (r.status_code, r.json()["error"]) == (400, "invalid_budget")
    assert budget(c)["monthlyUsd"] == 20


def test_put_budget_with_a_body_that_is_not_json_is_refused(tmp_path):
    c = Controllers(tmp_path)

    r = c.client.put("/budget", content=b"{", headers={**AUTH, "Content-Type": "application/json"})

    assert (r.status_code, r.json()["error"]) == (400, "invalid_budget")


def test_a_wake_once_spending_equals_the_budget_is_refused_and_boots_nothing(tmp_path):
    c = Controllers(tmp_path)
    m = a_stopped_machine(c)
    set_budget(c, 1.0)
    spent(c, 1.0)
    created, ops = len(c.cloud.created), dict(c.ops)

    r = wake(c.client, m)

    assert refused(r)
    assert (r.json()["spentUsd"], r.json()["monthlyUsd"]) == (1.0, 1.0)
    assert c.machine(m)["power"] == "stopped"
    assert (len(c.cloud.created), c.ops) == (created, ops)


def test_a_wake_with_spending_just_below_the_budget_boots(tmp_path):
    c = Controllers(tmp_path)
    m = a_stopped_machine(c)
    set_budget(c, 1.0)
    spent(c, 0.99)

    assert wake(c.client, m).status_code == 202

    assert c.machine(m)["power"] == "running"


def test_a_wake_forced_with_the_admin_token_boots_over_the_budget(tmp_path):
    c = Controllers(tmp_path)
    m = a_stopped_machine(c)
    set_budget(c, 0)

    r = c.client.post(f"/machines/{m}/wake", json={"force": True}, headers=AUTH)

    assert r.status_code == 202
    assert c.machine(m)["power"] == "running"


def test_a_wake_signed_with_a_machine_secret_is_refused_even_with_force(tmp_path):
    c = Controllers(tmp_path)
    m = a_stopped_machine(c)
    path, body = f"/machines/{m}/wake", json.dumps({"force": True}).encode()

    r = c.client.post(path, content=body, headers=signed_headers(m, c.controller.machine_secret(m), "POST", path, body))

    assert r.status_code == 403
    assert c.machine(m)["power"] == "stopped"


def test_a_wake_that_joins_a_starting_machine_or_finds_it_running_is_not_blocked(tmp_path):
    c = Controllers(tmp_path)
    running = create(c.client).json()["id"]
    starting = a_stopped_machine(c)
    op_id = wake(c.held().client, starting).json()["opId"]
    set_budget(c, 0)

    joined = wake(c.client, starting)

    assert (joined.status_code, joined.json()) == (202, {"opId": op_id})
    assert wake(c.client, running).status_code == 200


def test_a_wake_that_replaces_a_starting_machines_ended_operation_is_blocked(tmp_path):
    c = Controllers(tmp_path)
    m = a_stopped_machine(c)
    op_id = wake(c.held().client, m).json()["opId"]
    c.ops[op_id] = {**c.ops[op_id], "status": "failed"}  # its worker ended without writing the machine
    set_budget(c, 0)
    created = len(c.cloud.created)

    assert refused(wake(c.client, m))
    assert len(c.cloud.created) == created


def test_a_due_wake_over_the_budget_leaves_the_machine_asleep_and_the_next_tick_after_a_raise_wakes_it(tmp_path, capsys):
    c = Controllers(tmp_path)
    m = c.a_sleeping_machine(next_due_at=NOW_MS + MINUTE)
    set_budget(c, 1.0)

    spent(c, 1.0)  # the same run reads the stats, then checks the due wake against them

    assert c.machine(m)["power"] == "stopped"
    assert "budget" in capsys.readouterr().out
    set_budget(c, 2.0)
    c.now_ms += MINUTE  # well within the 15 minutes between due wakes
    c.tick()
    assert c.machine(m)["power"] == "running"


def test_a_create_over_the_budget_is_refused_and_force_overrides_it(tmp_path):
    c = Controllers(tmp_path)
    set_budget(c, 0)

    r = create(c.client)

    assert refused(r)
    assert (c.store.ids(), c.cloud.created, c.ops) == ([], [], {})
    forced = create(c.client, force=True)
    assert forced.status_code == 202
    assert c.machine(forced.json()["id"])["power"] == "running"


def test_the_first_refused_wake_in_a_month_is_recorded_and_a_new_month_starts_clear(tmp_path):
    c = Controllers(tmp_path)
    m = a_stopped_machine(c)
    set_budget(c, 0)
    first = c.now_ms
    assert refused(wake(c.client, m))
    c.now_ms += HOUR
    assert refused(wake(c.client, m))
    assert budget(c)["blockedAt"] == first
    assert set_budget(c, 0)["blockedAt"] == first
    c.now_ms = DEC_1

    assert budget(c)["blockedAt"] is None

    assert refused(wake(c.client, m))
    c.now_ms += MINUTE
    assert refused(wake(c.client, m))
    assert budget(c)["blockedAt"] == DEC_1


def test_a_refused_due_wake_is_recorded_too(tmp_path):
    c = Controllers(tmp_path)
    c.a_sleeping_machine(next_due_at=NOW_MS + MINUTE)
    set_budget(c, 0)

    c.tick()

    assert budget(c)["blockedAt"] == NOW_MS


def test_spending_counts_only_the_utc_month(tmp_path):
    c = Controllers(tmp_path)
    nov_1 = NOV_20 - 19 * DAY
    c.cloud.bill("m_gone", nov_1 - HOUR, 1.0)
    c.cloud.bill("m_gone", nov_1, 0.25)
    c.now_ms = nov_1 + HOUR + 5 * MINUTE
    c.tick()

    assert budget(c)["spentUsd"] == 0.25


def test_a_budget_write_while_another_container_holds_the_budgets_lease_answers_503(tmp_path):
    from t3modal_controller.store import StateStore
    from test_api import FakeVolume
    from test_lease import FakeClock, FakeDict, a_lease

    leases, lease_clock = FakeDict(), FakeClock()
    c = Controllers(tmp_path, store=StateStore(tmp_path, FakeVolume(), lease=a_lease(leases, lease_clock)))
    leases.data["lock:budget"] = {"owner": "another-container", "at": lease_clock.now_ms}

    r = c.client.put("/budget", json={"monthlyUsd": 5}, headers=AUTH)

    assert (r.status_code, r.json()["error"]) == (503, "state_locked")
    assert budget(c)["monthlyUsd"] == 20
