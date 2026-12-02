import assert from "node:assert/strict";
import { test } from "node:test";
import { displayLabel } from "../shared/contracts.js";

test("the privileged suffix is dropped only where privilege is marked separately", () => {
  assert.equal(displayLabel({ label: "Pod (+ Docker) (privileged)", privileged: true }), "Pod (+ Docker)");
  assert.equal(displayLabel({ label: "Pod (+ Docker)", privileged: true }), "Pod (+ Docker)");
  assert.equal(displayLabel({ label: "Pod (privileged)", privileged: false }), "Pod (privileged)");
});
