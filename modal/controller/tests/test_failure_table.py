"""Each row of the failure-handling table in implementation.md §6.6 has a test that injects the failure
and checks what the row says happens. A test names its row in a comment line above it, such as
`# §6.6: The disk snapshot fails`, with the row's Failure text exactly as the table has it. The first
test below reads the table and fails for a row no test names, or a tag that names no row.

The tests after it fill the rows that had no test, or only part of one, with a fake Cloud in place of
Modal. The laptop's notices for rows 1, 7 and 16 are tested in apps/service, with the same tags.
"""

import re
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
TAG = re.compile(r"^\s*(?:#|//) §6\.6: (.+?)\s*$")


def failure_rows() -> list[str]:
    """The Failure column of the table under '### 6.6 Failure handling', read from implementation.md."""
    lines = (REPO / "implementation.md").read_text().splitlines()
    start = lines.index("### 6.6 Failure handling")
    rows: list[str] = []
    for line in lines[start + 1 :]:
        if line.startswith("#"):
            break
        if line.startswith("|") and not line.startswith("|---"):
            rows.append(line.split("|")[1].strip())
    assert rows and rows[0] == "Failure", "the §6.6 table has no Failure column"
    return rows[1:]


def tagged_rows() -> dict[str, list[str]]:
    """Each row named by a tag in the controller's and the apps' test files, with where it was named."""
    files = [*(REPO / "modal/controller/tests").rglob("test_*.py"), *(REPO / "apps").glob("*/src/**/*.test.ts")]
    found: dict[str, list[str]] = {}
    for path in files:
        if "node_modules" in path.parts:
            continue
        for n, line in enumerate(path.read_text().splitlines(), 1):
            if m := TAG.match(line):
                found.setdefault(m.group(1), []).append(f"{path.relative_to(REPO)}:{n}")
    return found


def test_every_row_of_the_failure_table_has_a_test_and_every_tag_names_a_row():
    rows, tags = failure_rows(), tagged_rows()

    assert len(rows) == 18
    missing = [row for row in rows if row not in tags]
    unknown = {tag: where for tag, where in tags.items() if tag not in rows}
    assert not missing, "§6.6 rows with no test: " + "; ".join(missing)
    assert not unknown, "tags that name no §6.6 row: " + "; ".join(f"{t} ({', '.join(w)})" for t, w in unknown.items())


# The rows' new tests. Each runs the controller's API, and the timer where the row needs it, on a
# fake Cloud.

from fastapi.testclient import TestClient  # noqa: E402

from t3modal_controller.store import StateStore  # noqa: E402
from test_api import (  # noqa: E402, F401 (client and cloud are fixtures)
    AUTH,
    NOW_MS,
    FakeCloud,
    FakeVolume,
    StoreThatFailsAfter,
    a_running_machine,
    api_with,
    client,
    cloud,
    create,
)
from test_memory import memory_sleep  # noqa: E402
from test_power import a_cloud_whose_sandboxes_will_not_end, a_machine_with_two_sleep_images, machine, sleep, wake  # noqa: E402
from test_timer import MINUTE, Controllers  # noqa: E402


def op_of(client, r):
    return client.get(f"/ops/{r.json()['opId']}", headers=AUTH).json()


# §6.6: Writing the state file fails after a snapshot
def test_a_sleep_whose_state_write_fails_logs_the_image_and_the_machine(tmp_path, capsys):
    # The create writes twice and the start of the sleep once, so the write after the snapshot fails.
    client = TestClient(api_with(store=StoreThatFailsAfter(tmp_path, writes_allowed=3), cloud=FakeCloud()))
    machine_id, secret, sandbox_id, _ = a_running_machine(client)

    sleep(client, machine_id, secret, sandbox_id)

    assert f"image im-1 is not in machine {machine_id}'s state" in capsys.readouterr().out


class CloudWhoseImagesFailToCreate(FakeCloud):
    """Creating a sandbox from one of failing_images raises, as when Modal can't load the image."""

    def __init__(self):
        super().__init__()
        self.failing_images: set[str] = set()

    def create_sandbox(self, *, image_id, **kwargs):
        if image_id in self.failing_images:
            raise RuntimeError(f"image {image_id} could not be loaded")
        return super().create_sandbox(image_id=image_id, **kwargs)


# §6.6: A wake fails from `images[0]`
def test_a_wake_whose_newest_image_cannot_create_a_sandbox_boots_the_older_one_and_sets_the_newest_aside(tmp_path):
    cloud = CloudWhoseImagesFailToCreate()
    client = TestClient(api_with(store=StateStore(tmp_path, FakeVolume()), cloud=cloud))
    machine_id, _ = a_machine_with_two_sleep_images(client)
    cloud.failing_images.add("im-2")
    ended = list(cloud.terminated)

    r = wake(client, machine_id)

    assert op_of(client, r)["status"] == "done"
    m = machine(client, machine_id)
    assert (m["power"], cloud.booted[m["sandboxId"]]) == ("running", "im-1")
    assert m["restoredFromPrevious"] is True
    assert ([i["id"] for i in m["images"]], [i["id"] for i in m["failedImages"]]) == (["im-1"], ["im-2"])
    assert cloud.terminated == ended


class CloudWhoseImagesGetNoTokens(FakeCloud):
    """A sandbox booted from one of failing_images gets no connect tokens."""

    def __init__(self):
        super().__init__()
        self.failing_images: set[str] = set()

    def connect(self, sandbox_id, port):
        if self.booted.get(sandbox_id) in self.failing_images:
            raise RuntimeError("connect token request failed")
        return super().connect(sandbox_id, port)


# §6.6: A wake fails from `images[0]`
def test_a_wake_whose_newest_sandbox_gets_no_connect_tokens_ends_it_boots_the_older_image_and_sets_the_newest_aside(tmp_path):
    cloud = CloudWhoseImagesGetNoTokens()
    client = TestClient(api_with(store=StateStore(tmp_path, FakeVolume()), cloud=cloud))
    machine_id, _ = a_machine_with_two_sleep_images(client)
    cloud.failing_images.add("im-2")

    r = wake(client, machine_id)

    assert op_of(client, r)["status"] == "done"
    m = machine(client, machine_id)
    assert cloud.booted["sb-3"] == "im-2" and "sb-3" in cloud.terminated
    assert (m["power"], m["sandboxId"], cloud.booted["sb-4"]) == ("running", "sb-4", "im-1")
    assert m["restoredFromPrevious"] is True
    assert ([i["id"] for i in m["images"]], [i["id"] for i in m["failedImages"]]) == (["im-1"], ["im-2"])


# §6.6: Every image fails to boot
def test_a_wake_whose_images_all_fail_keeps_the_error_and_the_next_wake_tries_them_again(client, cloud):
    machine_id, _ = a_machine_with_two_sleep_images(client)
    cloud.silent_images |= {"im-1", "im-2"}
    assert op_of(client, wake(client, machine_id))["status"] == "failed"
    m = machine(client, machine_id)
    assert (m["power"], "didn't answer within 60 s" in m["error"]) == ("stopped", True)

    cloud.silent_images.clear()
    r = wake(client, machine_id)

    assert op_of(client, r)["status"] == "done"
    m = machine(client, machine_id)
    assert (m["power"], cloud.booted[m["sandboxId"]], m["error"]) == ("running", "im-2", None)
    assert ([i["id"] for i in m["images"]], m["failedImages"]) == (["im-2", "im-1"], [])


class CloudWhoseVmsCannotStart(FakeCloud):
    """Every create fails as a VM sandbox that can't start, and each try's arguments are kept."""

    def __init__(self):
        super().__init__()
        self.tried: list[dict] = []
        self.vms_start = True

    def create_sandbox(self, *, args, **kwargs):
        if self.vms_start:
            return super().create_sandbox(args=args, **kwargs)
        self.tried.append(args)
        raise RuntimeError("VM sandbox could not start")


# §6.6: A VM sandbox can't start
def test_a_wake_whose_vm_sandboxes_cannot_start_fails_with_modals_error_and_every_try_asked_for_a_vm(tmp_path):
    cloud = CloudWhoseVmsCannotStart()
    client = TestClient(api_with(store=StateStore(tmp_path, FakeVolume()), cloud=cloud))
    machine_id, _ = a_machine_with_two_sleep_images(client)
    cloud.vms_start = False

    op = op_of(client, wake(client, machine_id))

    assert (op["status"], op["error"]) == ("failed", "RuntimeError: VM sandbox could not start")
    assert [args["runtime"] for args in cloud.tried] == ["vm", "vm"]
    m = machine(client, machine_id)
    assert (m["power"], m["error"]) == ("stopped", "RuntimeError: VM sandbox could not start")
    assert ([i["id"] for i in m["images"]], m["failedImages"]) == (["im-2", "im-1"], [])


# §6.6: Ending the sandbox fails after the snapshot and state write
def test_after_a_sleep_whose_sandbox_would_not_end_a_wake_adopts_it_and_its_next_sleep_saves_a_newer_image(client, cloud):
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    end = cloud.terminate
    a_cloud_whose_sandboxes_will_not_end(cloud)
    sleep(client, machine_id, secret, sandbox_id)  # stopped in the state, still running on Modal
    cloud.terminate = end
    # The state names no sandbox, so the daemon's own next sleep is refused until a wake adopts it.
    assert sleep(client, machine_id, secret, sandbox_id).status_code == 409

    wake(client, machine_id)
    assert machine(client, machine_id)["sandboxId"] == sandbox_id
    r = sleep(client, machine_id, secret, sandbox_id)

    assert op_of(client, r)["status"] == "done"
    assert cloud.snapshots == [sandbox_id, sandbox_id]
    assert [i["id"] for i in machine(client, machine_id)["images"]] == ["im-2", "im-1"]


# §6.6: A laptop wake and a timer wake race
def test_a_due_wake_that_read_the_machine_stopped_just_before_a_laptop_wake_started_it_leaves_the_machine_to_that_wake(tmp_path):
    c = Controllers(tmp_path)
    machine_id = c.a_sleeping_machine(next_due_at=NOW_MS + 10 * MINUTE)
    # An earlier due wake, so the machine's wake log isn't empty.
    c.now_ms = NOW_MS + 8 * MINUTE
    c.tick()
    c.now_ms = NOW_MS + 30 * MINUTE
    c.sleeps(machine_id, next_due_at=NOW_MS + 40 * MINUTE)
    c.now_ms = NOW_MS + 38 * MINUTE
    begin_wake = c.controller.begin_wake
    laptop: list[str] = []

    def laptop_wakes_first(mid, **kwargs):
        # The timer read the machine stopped, and the laptop's wake takes the lease before the timer's.
        if kwargs.get("due"):
            laptop.append(wake(c.held().client, mid).json()["opId"])
        return begin_wake(mid, **kwargs)

    c.controller.begin_wake = laptop_wakes_first
    created, earlier = len(c.cloud.created), set(c.ops)

    c.tick()

    assert len(laptop) == 1
    assert [op_id for op_id, op in c.ops.items() if op["kind"] == "wake" and op_id not in earlier] == laptop
    m = c.store.get(machine_id)
    assert (m.power, m.start_op_id) == ("starting", laptop[0])
    assert len(c.cloud.created) == created


# §6.6: A laptop wake and a timer wake race
def test_a_laptop_wake_that_meets_the_timers_due_wake_starting_the_machine_joins_its_operation(tmp_path):
    c = Controllers(tmp_path)
    machine_id = c.a_sleeping_machine(next_due_at=NOW_MS + 10 * MINUTE)
    c.now_ms = NOW_MS + 8 * MINUTE
    c.controller.tick(start=lambda op_id: None)  # the due wake's worker hasn't run yet
    due = c.store.get(machine_id).start_op_id
    created = len(c.cloud.created)

    r = wake(c.client, machine_id)

    assert (r.status_code, r.json()) == (202, {"opId": due})
    assert [op["id"] for op in c.ops.values() if op["kind"] == "wake"] == [due]
    assert len(c.cloud.created) == created


# §6.6: Writing the state fails after a memory snapshot
def test_a_memory_sleep_that_cannot_record_its_snapshot_leaves_the_machine_stopping_for_20_minutes_then_running_on_the_ended_sandbox(tmp_path):
    c = Controllers(tmp_path, store=StoreThatFailsAfter(tmp_path, writes_allowed=4))
    machine_id = create(c.client).json()["id"]  # 2 writes
    sandbox_id = c.machine(machine_id)["sandboxId"]
    assert memory_sleep(c, machine_id)["status"] == "failed"
    assert sandbox_id not in c.cloud.running.values()
    c.store.writes_allowed = 100

    c.now_ms = NOW_MS + 19 * MINUTE
    assert wake(c.client, machine_id).status_code == 409

    c.now_ms = NOW_MS + 21 * MINUTE
    r = wake(c.client, machine_id)
    assert (r.status_code, r.json()["sandboxId"]) == (200, sandbox_id)
