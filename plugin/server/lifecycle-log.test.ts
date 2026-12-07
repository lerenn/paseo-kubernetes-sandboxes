import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { lifecycle, warmMissReason } from "./lifecycle-log.js";

test("the logger emits bounded correlation fields and ignores unexpected data", () => {
  const records: string[] = [];
  const identity = {
    workspaceId: "wks_test", launchId: "a".repeat(129), reservationId: "0123abcd",
    podUid: "https://abc:private@example.test", stderr: "raw-error-canary", env: { TOKEN: "secret-canary" },
    prompt: "prompt-canary",
  };
  lifecycle("provision", "failed", identity, { reason: "unavailable", write: (line) => records.push(line) });
  const [{ time, ...event }] = records.map((line) => JSON.parse(line));
  assert.ok(Number.isFinite(Date.parse(time)));
  assert.deepEqual(event, {
    event: "sandbox.lifecycle", version: 1, phase: "provision", outcome: "failed",
    workspaceId: "wks_test", workspaceKey: createHash("sha256").update("wks_test").digest("hex"),
    reservationId: "0123abcd", reason: "unavailable",
  });
  assert.doesNotMatch(records[0]!, /canary|private|example|https/);
  assert.equal(warmMissReason("the matching warm pod is still starting"), "pod-starting");
  assert.equal(warmMissReason("surprise https://user:secret@example.test"), "other");
});
