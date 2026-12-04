"""Real-Modal test for #34: the deployed controller reads Modal's daily billing report with its own
credentials, and GET /usage answers controllerUsd as a number, or null when the read fails or has no
row. It boots no sandbox.

Modal bills a day only after it ends, and its rows arrive late. So this run's own cost can't show up
here. A number comes from earlier days of t3modal-controller-it, which earlier real-Modal runs leave.
The test needs one such run in the 30 days before it.

Opt-in: T3MODAL_IT=1 T3MODAL_IT_CLAUDE_TOKEN_FILE=<file> uv run pytest tests/it/test_controller_cost_report.py -s
It shares the deploy and the teardown sweep in conftest.py.
"""

import os
import time

import pytest

pytestmark = pytest.mark.skipif(os.environ.get("T3MODAL_IT") != "1", reason="real-Modal suite, set T3MODAL_IT=1")

from conftest import APP_NAME, http, log  # noqa: E402

DAY_S = 86_400


def day_start_s(t: float) -> int:
    return int(t) - int(t) % DAY_S


def usage(url: str, admin: str, since_s: int) -> dict:
    t = time.monotonic()
    status, body = http("GET", f"{url}/usage?since={since_s}", token=admin, timeout=120)
    log(f"GET /usage from {time.strftime('%Y-%m-%d', time.gmtime(since_s))} took {time.monotonic() - t:.2f} s")
    assert status == 200, body
    return body


def local_bill(since_s: int, until_s: int) -> dict[str, float]:
    """The IT app's bill per UTC day, read here with the test's own credentials, as the controller reads it."""
    from datetime import datetime, timezone

    import modal
    from t3modal_controller.usage import bill_by_day

    def utc(s: int) -> datetime:
        return datetime.fromtimestamp(s, timezone.utc)

    rows = modal.Workspace.from_context().billing.report(start=utc(since_s), end=utc(until_s), resolution="d")
    return bill_by_day(rows, APP_NAME)


def test_the_deployed_controller_reads_its_own_cost_from_the_billing_report(controller):
    url, admin = controller["url"], controller["admin"]
    since = day_start_s(time.time()) - 30 * DAY_S

    body = usage(url, admin, since)
    own = body["controllerUsd"]
    log(f"controllerUsd over 30 days is {'null' if own is None else 'a number'}")
    if own is None:
        # The controller hides why it answered null. A read from here tells a failure from an empty report.
        try:
            bill = local_bill(since, int(time.time()))
        except Exception as e:
            pytest.fail(f"the billing report can't be read from here either: {type(e).__name__}: {e}")
        if not bill:
            pytest.skip(f"the billing report has no {APP_NAME} row in the last 30 days, so there is no cost to read")
        pytest.fail(f"the report has {len(bill)} days of {APP_NAME} rows, but the deployed function answered null")
    assert isinstance(own, float | int) and own >= 0


def test_the_apps_bill_on_a_past_day_is_at_least_its_sandboxes_stats_that_day(controller):
    """The controller subtracts its sandboxes' stats from its app's bill, so the bill must include them."""
    url, admin = controller["url"], controller["admin"]
    since = day_start_s(time.time()) - 30 * DAY_S

    sandboxes: dict[str, float] = {}
    for m in usage(url, admin, since)["machines"]:
        for day, usd in m["costByDay"].items():
            sandboxes[day] = sandboxes.get(day, 0.0) + usd
    try:
        bill = local_bill(since, int(time.time()))
    except Exception as e:
        pytest.fail(f"the billing report can't be read: {type(e).__name__}: {e}")
    days = sorted(d for d in bill if sandboxes.get(d, 0) > 0)
    log(f"{len(days)} past day(s) have both a bill row and sandbox stats")
    if not days:
        pytest.skip(f"no day in the last 30 has both a {APP_NAME} bill row and sandbox stats in the IT store")
    for d in days:
        log(f"{d}: bill ${bill[d]:.2f}, sandbox stats ${sandboxes[d]:.2f}")
    # Cents of rounding between the two reports aren't a missing sandbox.
    assert all(bill[d] >= sandboxes[d] - 0.01 for d in days), {d: (round(bill[d], 2), round(sandboxes[d], 2)) for d in days}


def test_a_failed_or_empty_billing_read_answers_null_and_the_rest_of_the_usage(controller):
    url, admin = controller["url"], controller["admin"]
    now = time.time()

    # Modal refuses a daily report over more than 31 days.
    failed = usage(url, admin, day_start_s(now) - 40 * DAY_S)
    assert failed["controllerUsd"] is None
    assert isinstance(failed["totalUsd"], float | int) and isinstance(failed["machines"], list)

    # Today isn't over, so the report has no row for it yet.
    empty = usage(url, admin, day_start_s(now))
    assert empty["controllerUsd"] is None
    assert isinstance(empty["totalUsd"], float | int)
