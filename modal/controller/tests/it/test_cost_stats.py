"""Real-Modal test for #15, PR 1: the per-tag stats reach the controller, and GET /usage counts a
deleted machine. The test deploy has no schedule, so the test calls the timer itself.

Opt-in: T3MODAL_IT=1 T3MODAL_IT_CLAUDE_TOKEN_FILE=<file> uv run pytest tests/it/test_cost_stats.py -s
It shares the deploy and the teardown sweep in conftest.py.
"""

import importlib
import os
import time
from datetime import datetime, timezone

import pytest

pytestmark = pytest.mark.skipif(os.environ.get("T3MODAL_IT") != "1", reason="real-Modal suite, set T3MODAL_IT=1")

from conftest import APP_NAME, T3_VERSION, http, log  # noqa: E402

HOUR_MS = 3600_000


def hour_start_ms() -> int:
    now = int(time.time() * 1000)
    return now - now % HOUR_MS


def test_the_timer_reads_the_per_tag_stats_and_usage_counts_a_deleted_machine(controller):
    import modal

    url, admin = controller["url"], controller["admin"]

    def wait_for_op(op_id: str, limit_s: float = 15 * 60) -> dict:
        t = time.monotonic()
        while time.monotonic() - t < limit_s:
            op = http("GET", f"{url}/ops/{op_id}", token=admin)[1]
            if op.get("status") != "running":
                return op
            time.sleep(3)
        raise AssertionError(f"operation {op_id} still running after {limit_s} s")

    hour_at_start = hour_start_ms()
    status, created = http("POST", f"{url}/machines", token=admin, body={"name": "cost-it", "size": "small", "t3Version": T3_VERSION}, timeout=180)
    assert status == 202, created
    machine_id = created["id"]
    assert wait_for_op(created["opId"]).get("status") == "done"
    running_at = time.monotonic()
    log("the machine runs")

    # The adapter the timer uses, called from here against the test deploy's app. Each real-Modal
    # run deploys a new app, since the teardown stops it, so only this run's sandboxes have stats,
    # and all of them in the current hour.
    os.environ["T3MODAL_NAME_SUFFIX"] = "-it"
    app = importlib.reload(importlib.import_module("app"))
    assert app.APP_NAME == APP_NAME
    cloud = app.ModalCloud()
    until = hour_start_ms()
    t = time.monotonic()
    week = cloud.costs(since_ms=until - 7 * 24 * HOUR_MS, until_ms=until)
    log(f"one stats call for the 7 days before this hour took {time.monotonic() - t:.2f} s and found {len(week)} machine(s)")
    assert all(isinstance(k, str) and isinstance(v, float) and v >= 0 for k, v in week.items())

    # The hour still running, through the adapter if Modal takes an until in the future.
    seen = None
    try:
        while time.monotonic() - running_at < 5 * 60:
            this_hour = cloud.costs(since_ms=hour_at_start, until_ms=hour_at_start + HOUR_MS)
            if machine_id in this_hour:
                seen = this_hour[machine_id]
                break
            time.sleep(15)
        log(f"the adapter {'found' if seen is not None else 'did not find'} the machine in the current hour after {time.monotonic() - running_at:.0f} s: ${seen or 0:.6f}")
        if hour_start_ms() == hour_at_start:
            assert seen is not None and seen > 0
    except modal.exception.InvalidError as e:
        log(f"Modal refused an until in the future: {e}")
        groups = list(modal.App.lookup(APP_NAME).sandboxes.stats(since=datetime.fromtimestamp(hour_at_start / 1000, timezone.utc), group_by_tags=["t3modal"]))
        log(f"the current hour's stats with no until: {len(groups)} group(s), {'with' if any(g.tags.get('t3modal') == machine_id for g in groups) else 'without'} the machine")

    assert http("DELETE", f"{url}/machines/{machine_id}", token=admin)[0] == 200
    log("deleted the machine")

    timer = modal.Function.from_name(APP_NAME, "timer")
    t = time.monotonic()
    timer.remote()
    first_s = time.monotonic() - t
    t = time.monotonic()
    timer.remote()  # the same hour, so this run reads no stats
    second_s = time.monotonic() - t
    log(f"timer with the cost step: {first_s:.1f} s, without it in the same hour: {second_s:.1f} s")

    status, usage = http("GET", f"{url}/usage", token=admin)
    assert status == 200, usage
    hour_now = hour_start_ms()
    assert usage["statsUntil"] in (hour_at_start, hour_now), usage["statsUntil"]
    [deleted] = [m for m in usage["machines"] if m["id"] == machine_id]
    assert (deleted["name"], deleted["deleted"]) == ("cost-it", True)
    log(f"usage: {len(usage['machines'])} machine(s), ${usage['totalUsd']:.4f} this month; the deleted one ${deleted['reportedUsd']:.4f} reported, ${deleted['estimatedUsd']:.4f} estimated")
    if hour_now == hour_at_start:
        # Its run lies after statsUntil, so the estimate covers it.
        assert deleted["estimatedUsd"] > 0
    else:
        log("the hour turned during the test, so the estimate check is skipped")
