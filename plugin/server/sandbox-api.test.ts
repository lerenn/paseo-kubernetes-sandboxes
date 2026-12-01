import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { compatibleSandboxApi, sandboxApiHeader, sandboxApiOffer, supportedSandboxApis } from "../shared/contracts.js";

test("the plugin's sandbox API level mirrors the Gateway's and accepts pre-handshake Gateways", () => {
  const source = readFileSync(new URL("../../controller/sandbox-api.mjs", import.meta.url), "utf8");
  assert.match(source, new RegExp(`sandboxApiHeader = "${sandboxApiHeader}"`));
  assert.match(source, new RegExp(`supportedSandboxApis = Object\\.freeze\\(\\[${supportedSandboxApis.join(", ")}\\]\\)`));
  assert.equal(compatibleSandboxApi(undefined), true);
  for (const level of supportedSandboxApis) assert.equal(compatibleSandboxApi(String(level)), true);
  assert.equal(sandboxApiOffer, supportedSandboxApis.join(","));
  const launcher = readFileSync(new URL("../launcher/sandbox-exec.mjs", import.meta.url), "utf8");
  assert.match(launcher, new RegExp(`const sandboxApiOffer = "${sandboxApiOffer}";`));
  for (const value of ["1", "3", "", "x", ["2", "2"]]) assert.equal(compatibleSandboxApi(value), false, String(value));
});
