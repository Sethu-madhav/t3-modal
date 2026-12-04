import assert from "node:assert/strict";
import { test } from "node:test";
import { sandboxStart } from "./restored.ts";

const NOW = 1_763_600_000_000;
const UPTIME_MS = 3 * 60 * 60_000;

test("the daemon takes its start time from T3MODAL_STARTED_AT", () => {
  assert.equal(sandboxStart({ saved: null, env: String(NOW - 7_200_000), now: NOW, uptimeMs: UPTIME_MS }), NOW - 7_200_000);
});

test("a restored.json from this boot overrides the environment", () => {
  const saved = { sandboxId: "sb-2", startedAt: NOW - 60_000 };
  assert.equal(sandboxStart({ saved, env: String(NOW - 7_200_000), now: NOW, uptimeMs: UPTIME_MS }), NOW - 60_000);
});

test("without either, or with a start that isn't a time, the start is the kernel's boot time", () => {
  for (const env of [undefined, "", "soon", "-5", "0", "1.5", String(NOW + 1)]) {
    assert.equal(sandboxStart({ saved: null, env, now: NOW, uptimeMs: UPTIME_MS }), NOW - UPTIME_MS, String(env));
  }
});

test("an uptime that can't be read counts from now", () => {
  assert.equal(sandboxStart({ saved: null, env: undefined, now: NOW, uptimeMs: NaN }), NOW);
});

test("a start time equal to now is a time, as when the daemon starts in the same millisecond", () => {
  assert.equal(sandboxStart({ saved: null, env: String(NOW), now: NOW, uptimeMs: UPTIME_MS }), NOW);
});
