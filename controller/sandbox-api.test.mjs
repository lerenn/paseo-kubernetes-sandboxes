import assert from "node:assert/strict";
import { test } from "node:test";
import { compatibleSandboxApi, IncompatibleSandboxApi, negotiateSandboxApi, sandboxApi, sandboxApiOffer,
  supportedSandboxApis } from "./sandbox-api.mjs";

test("sandbox API negotiation serves the highest shared level and treats a missing offer as level 2", () => {
  assert.equal(sandboxApi, Math.max(...supportedSandboxApis));
  assert.equal(sandboxApiOffer, supportedSandboxApis.join(","));
  assert.equal(negotiateSandboxApi(undefined), 2);
  assert.equal(negotiateSandboxApi("2"), 2);
  assert.equal(negotiateSandboxApi("1,2,3"), 2);
  assert.equal(negotiateSandboxApi(" 2 , 3"), 2);
  for (const offer of ["1", "3", "3,4", "", "x", "2,x", "02", "2.0", ["2"]]) {
    assert.equal(negotiateSandboxApi(offer), undefined, JSON.stringify(offer));
  }
  assert.equal(compatibleSandboxApi(undefined), true);
  assert.equal(compatibleSandboxApi("2"), true);
  for (const echoed of ["1", "3", "2,3", "", "x"]) assert.equal(compatibleSandboxApi(echoed), false, echoed);
  assert.equal(new IncompatibleSandboxApi("Gateway", "3", "controller").message,
    "The Gateway speaks sandbox API 3, but this controller supports 2. " +
    "Upgrade the Gateway, every backend and the Paseo plugin to the same release.");
  assert.match(new IncompatibleSandboxApi("controller for backend safe", undefined).message, /API 2 \(no version header\).*this Gateway/);
});
