import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { compatibleSandboxApi, initialSandboxApi, levelForPeer, sandboxApi, sandboxApiHeader, supportedSandboxApis } from "../shared/contracts.js";

test("the plugin's sandbox API level mirrors the Gateway's and accepts pre-handshake Gateways", () => {
  const source = readFileSync(new URL("../../gateway/internal/gateway/upstream.go", import.meta.url), "utf8");
  assert.equal(/sandboxAPIHeader\s*= "([^"]+)"/.exec(source)?.[1].toLowerCase(), sandboxApiHeader);
  assert.deepEqual(supportedSandboxApis, [Number(/initialSandboxAPI\s*= "(\d+)"/.exec(source)?.[1])]);
  assert.equal(compatibleSandboxApi(undefined), true);
  for (const level of supportedSandboxApis) assert.equal(compatibleSandboxApi(String(level)), true);
  assert.equal(sandboxApi, Math.max(...supportedSandboxApis));
  const launcher = readFileSync(new URL("../launcher/sandbox-exec.mjs", import.meta.url), "utf8");
  assert.match(launcher, new RegExp(`const sandboxApi = ${sandboxApi};`));
  assert.match(launcher, new RegExp(`const supportedSandboxApis = \\[${supportedSandboxApis.join(", ")}\\];`));
  for (const value of ["1", "3", "", "x", ["2", "2"]]) assert.equal(compatibleSandboxApi(value), false, String(value));
});

test("the plugin starts at its oldest level and follows the levels the Gateway advertises", () => {
  assert.equal(initialSandboxApi, Math.min(...supportedSandboxApis));
  assert.equal(levelForPeer(undefined), 2);
  assert.equal(levelForPeer("2,3"), 2);
  assert.equal(levelForPeer("3"), undefined);
  assert.equal(levelForPeer(["2", "3"]), undefined);
});
