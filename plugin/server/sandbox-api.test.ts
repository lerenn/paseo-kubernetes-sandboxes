import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { compatibleSandboxApi, sandboxApi, sandboxApiHeader, supportedSandboxApis } from "../shared/contracts.js";

test("the plugin's sandbox API level mirrors the Gateway's and accepts pre-handshake Gateways", () => {
  const source = readFileSync(new URL("../../controller/sandbox-api.mjs", import.meta.url), "utf8");
  assert.match(source, new RegExp(`sandboxApiHeader = "${sandboxApiHeader}"`));
  assert.match(source, new RegExp(`sandboxApi = ${sandboxApi};`));
  assert.match(source, new RegExp(`supportedSandboxApis = Object\\.freeze\\(\\[${supportedSandboxApis.join(", ")}\\]\\)`));
  assert.equal(compatibleSandboxApi(undefined), true);
  assert.equal(compatibleSandboxApi(String(sandboxApi)), true);
  for (const value of ["1", "3", "", "x", ["2", "2"]]) assert.equal(compatibleSandboxApi(value), false, String(value));
});
