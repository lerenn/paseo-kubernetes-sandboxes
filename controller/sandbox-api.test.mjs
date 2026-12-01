import assert from "node:assert/strict";
import { test } from "node:test";
import { compatibleSandboxApi, IncompatibleSandboxApi, initialSandboxApi, levelForPeer, negotiateSandboxApi, refusal,
  sandboxApi, sandboxApiSupported, supportedSandboxApis } from "./sandbox-api.mjs";

test("a request is served at exactly the level it names, and a missing level is the pre-handshake level 2", () => {
  assert.equal(sandboxApi, Math.max(...supportedSandboxApis));
  assert.equal(negotiateSandboxApi(undefined), 2);
  assert.equal(negotiateSandboxApi("2"), 2);
  for (const level of ["1", "3", "2,3", "", "x", "02", "2.0", ["2"]]) {
    assert.equal(negotiateSandboxApi(level), undefined, JSON.stringify(level));
  }
  assert.equal(compatibleSandboxApi(undefined), true);
  assert.equal(compatibleSandboxApi("2"), true);
  for (const echoed of ["1", "3", "2,3", "", "x"]) assert.equal(compatibleSandboxApi(echoed), false, echoed);
  const error = new IncompatibleSandboxApi("Gateway", "3", "controller");
  assert.equal(error.message, "The Gateway speaks sandbox API 3, but this controller supports 2. " +
    "Upgrade the Gateway, every backend and the Paseo plugin to the same release.");
  assert.deepEqual(refusal(error), { error: error.message, sandboxApi: { supported: [2] } });
  assert.match(new IncompatibleSandboxApi("controller for backend safe", undefined).message, /API 2 \(no version header\).*this Gateway/);
});

test("a requester starts at its oldest level and moves to the highest level the peer advertises", () => {
  assert.equal(initialSandboxApi, Math.min(...supportedSandboxApis));
  assert.equal(sandboxApiSupported, supportedSandboxApis.join(","));
  // A peer from before v0.8.3 advertises nothing and reads only level 2.
  assert.equal(levelForPeer(undefined), 2);
  assert.equal(levelForPeer("2"), 2);
  assert.equal(levelForPeer("1,2,3"), 2);
  assert.equal(levelForPeer(" 2 , 9 "), 2);
  for (const advertised of ["3", "1", "", "x"]) assert.equal(levelForPeer(advertised), undefined, advertised);
});
