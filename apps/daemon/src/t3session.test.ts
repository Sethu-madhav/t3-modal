import assert from "node:assert/strict";
import { test } from "node:test";
import { failureTag } from "./t3session.ts";

const failure = (cause: unknown) => ({ _tag: "Failure", cause: [cause] }) as never;

test("failureTag reads the error's tag, or the cause's when the error has none", () => {
  assert.equal(failureTag(failure({ _tag: "Fail", error: { _tag: "TerminalCwdNotFoundError", message: "Terminal cwd does not exist: /x" } })), "TerminalCwdNotFoundError");
  assert.equal(failureTag(failure({ _tag: "Die", defect: "boom /home/t3" })), "Die");
  assert.equal(failureTag(undefined), "UnknownError");
  assert.equal(failureTag({ _tag: "Success", value: 1 } as never), "UnknownError");
});

test("failureTag reads anything but a plain identifier as UnknownError, so a log line never holds a path", () => {
  for (const tag of ["Terminal cwd /home/t3", "a\nb", "", "9Lives", "x".repeat(65), 7]) {
    assert.equal(failureTag(failure({ _tag: "Fail", error: { _tag: tag } })), "UnknownError", JSON.stringify(tag));
  }
  assert.equal(failureTag(failure({ _tag: "Fail", error: { _tag: "x".repeat(64) } })), "x".repeat(64));
});
