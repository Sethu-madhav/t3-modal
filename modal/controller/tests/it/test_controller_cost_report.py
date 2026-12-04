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

from conftest import http, log  # noqa: E402

DAY_S = 86_400


def day_start_s(t: float) -> int:
    return int(t) - int(t) % DAY_S


def usage(url: str, admin: str, since_s: int) -> dict:
    t = time.monotonic()
    status, body = http("GET", f"{url}/usage?since={since_s}", token=admin, timeout=120)
    log(f"GET /usage from {time.strftime('%Y-%m-%d', time.gmtime(since_s))} took {time.monotonic() - t:.2f} s")
    assert status == 200, body
    return body


def test_the_deployed_controller_reads_its_own_cost_from_the_billing_report(controller):
    url, admin = controller["url"], controller["admin"]
    now = time.time()

    body = usage(url, admin, day_start_s(now) - 30 * DAY_S)
    own = body["controllerUsd"]
    log(f"controllerUsd over 30 days is {'null' if own is None else 'a number'}")
    assert isinstance(own, float | int) and own >= 0, "the deployed function could not read the billing report"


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
