import assert from "node:assert/strict";
import { test } from "node:test";
import { compatibleSandboxApi, IncompatibleSandboxApi, peerSandboxApi, sandboxApi, supportedSandboxApis } from "./sandbox-api.mjs";

test("sandbox API levels: a missing header is the last pre-handshake level, and junk is unsupported", () => {
  assert.ok(supportedSandboxApis.includes(sandboxApi));
  assert.equal(peerSandboxApi(undefined), 2);
  assert.equal(peerSandboxApi("2"), 2);
  for (const value of ["", "0", "02", "2.0", "x", "99999", "1e1"]) assert.ok(Number.isNaN(peerSandboxApi(value)), value);
  assert.equal(compatibleSandboxApi(undefined), true);
  assert.equal(compatibleSandboxApi(String(sandboxApi)), true);
  assert.equal(compatibleSandboxApi("1"), false);
  assert.equal(compatibleSandboxApi("3"), false);
  assert.match(new IncompatibleSandboxApi("Gateway", "3").message,
    /^The Gateway speaks sandbox API 3, but this controller supports 2\. Upgrade the Gateway and every backend to the same release\.$/);
  assert.match(new IncompatibleSandboxApi("controller for backend safe", undefined).message, /API 2 \(no version header\).*this Gateway/);
});
