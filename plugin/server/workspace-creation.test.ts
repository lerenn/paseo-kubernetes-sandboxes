import assert from "node:assert/strict";
import { test } from "node:test";
import { executionKey, withWorkspaceExecution } from "../shared/execution.js";
import { settingsSchema } from "../shared/settings.js";
import { prepareWorkspaceCreation, workspaceCreationExecution } from "./workspace-creation.js";

const preferred = { connectionId: "gateway", profile: "standard", privileged: false };
const alternate = { connectionId: "gateway", profile: "alternate", privileged: false };
const gateway = {
  id: "gateway", name: "Gateway", gateway: true,
  controllerUrl: "https://fixture.invalid", tokenFile: "/fixture/token",
};
const config = settingsSchema.parse({ connections: [gateway], defaultExecution: preferred });
const profiles = async () => [
  { id: "standard", label: "Renamed standard", privileged: false },
  { id: "alternate", label: "Alternate", privileged: false },
];

test("a host's saved default fills an empty request and explicit choices take precedence", async () => {
  const reloaded = settingsSchema.parse(JSON.parse(JSON.stringify(config)));
  assert.deepEqual(await workspaceCreationExecution(reloaded, {}, profiles), preferred);
  assert.deepEqual(await workspaceCreationExecution(config, { [executionKey]: alternate }, profiles), alternate);
  assert.equal(await workspaceCreationExecution(config, { [executionKey]: "local" }, profiles), "local");
  for (const settings of [{}, { ...config, defaultExecution: null }]) {
    assert.equal(await workspaceCreationExecution(settingsSchema.parse(settings), {}, profiles), undefined);
  }
  assert.deepEqual(withWorkspaceExecution(reloaded, [{ id: "existing" }]).workspaces, []);
});

test("revoked, unreachable, removed and privilege-changed defaults require an override", async () => {
  const revoked = async () => [{ id: "alternate", label: "Alternate", privileged: false }];
  await assert.rejects(workspaceCreationExecution(config, {}, revoked), /Default Execution profile is unavailable/);
  assert.deepEqual(await workspaceCreationExecution(config, { [executionKey]: alternate }, revoked), alternate);

  const offline = async () => { throw new Error("Unavailable"); };
  await assert.rejects(workspaceCreationExecution(config, {}, offline), /profiles could not be checked/);
  assert.equal(await workspaceCreationExecution(config, { [executionKey]: "local" }, offline), "local");

  await assert.rejects(workspaceCreationExecution({ ...config, connections: [] }, {}, profiles), /Gateway "gateway" is unavailable/);
  await assert.rejects(workspaceCreationExecution(config, {}, async () => [
    { id: "standard", label: "Standard", privileged: true },
  ]), /privilege changed/);
});

test("current host policy rejects Local even when the preference was previously allowed", async () => {
  const local = settingsSchema.parse({ defaultExecution: "local" });
  assert.equal(await workspaceCreationExecution(local, undefined, profiles), "local");
  await assert.rejects(workspaceCreationExecution({ ...local, requireSandboxProfile: true }, {}, profiles), /requires a sandbox profile/);
  await assert.rejects(workspaceCreationExecution({ ...config, requireSandboxProfile: true }, { [executionKey]: "local" }, profiles), /requires a sandbox profile/);
});

test("native setup receives the chosen workspace metadata and original source", async () => {
  const request = {
    workspaceId: "workspace",
    source: { kind: "directory" as const, path: "/workspace" },
    metadata: { extra: "kept" },
  };
  const selected = await prepareWorkspaceCreation(config, request, profiles);
  assert.deepEqual(selected, { ...request, metadata: { extra: "kept", [executionKey]: preferred } });
  assert.equal(selected?.source, request.source);
  await assert.rejects(prepareWorkspaceCreation(
    { ...config, defaultExecution: null, requireSandboxProfile: true }, request, profiles,
  ), /Select one in Execution before creating the workspace/);
});

test("a caller's metadata (no screen involved) is validated with errors that name the valid values", async () => {
  await assert.rejects(workspaceCreationExecution(config, { [executionKey]: "pod" }, profiles), /Invalid metadata "kubernetes-sandbox.execution".*"local"/);
  await assert.rejects(workspaceCreationExecution(config, { [executionKey]: { connectionId: "gateway", profile: "standard" } }, profiles), /Invalid metadata/);
  await assert.rejects(workspaceCreationExecution(config, { [executionKey]: { ...preferred, connectionId: "nope" } }, profiles), /Gateway "nope" is unavailable.*configured: gateway/);
  await assert.rejects(workspaceCreationExecution(config, { [executionKey]: { ...preferred, profile: "docker" } }, profiles), /"docker" with privileged: false.*valid: standard \(privileged: false\), alternate \(privileged: false\)/);
});
