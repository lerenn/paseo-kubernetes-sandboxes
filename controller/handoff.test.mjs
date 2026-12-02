import assert from "node:assert/strict";
import { test } from "node:test";
import { createLeaseLeadership } from "./lease.mjs";
import { activeWorkspaceNames, activeWorkspaceNamesFromLeases, createControllerHandoff, hasReplacementController } from "./handoff.mjs";

function leaseFixture() {
  let time = 1_800_000_000_000;
  let lease;
  let version = 0;
  const kube = {
    async getLease() { return lease && structuredClone(lease); },
    async createLease(value) {
      if (lease) throw Object.assign(new Error("conflict"), { status: 409 });
      lease = { ...structuredClone(value), metadata: { ...value.metadata, resourceVersion: String(++version) } };
      return structuredClone(lease);
    },
    async replaceLease(_name, value) {
      if (!lease || value.metadata.resourceVersion !== lease.metadata.resourceVersion) {
        throw Object.assign(new Error("conflict"), { status: 409 });
      }
      lease = { ...structuredClone(value), metadata: { ...value.metadata, resourceVersion: String(++version) } };
      return structuredClone(lease);
    },
  };
  return { kube, now: () => time, setTime: (value) => { time = value; } };
}

test("replacement rollout hands off leadership while the old exec remains protected until close", async () => {
  const fixture = leaseFixture();
  const old = createLeaseLeadership({ ...fixture, name: "sandbox-leader", identity: "old" });
  const next = createLeaseLeadership({ ...fixture, name: "sandbox-leader", identity: "new" });
  const oldPod = { metadata: { name: "old", labels: { "pod-template-hash": "old-hash" } }, status: { phase: "Running" } };
  const candidate = { metadata: { name: "new", labels: { "pod-template-hash": "new-hash" } }, status: { phase: "Running" } };
  const unchanged = { metadata: { name: "other", labels: { "pod-template-hash": "old-hash" } }, status: { phase: "Running" } };
  const activity = new Map([["workspace-1", { active: 1 }]]);
  let inflightMutations = 1;
  let oldStreamOpen = true;
  let retirementCount = 0;
  let oldReady = true;
  let drainLease;

  await old.contend();
  const handoff = createControllerHandoff({
    leadership: old,
    hasInflightWrites: () => inflightMutations > 0,
    publishDrainRecord: async () => {
      const drainedNames = activeWorkspaceNames(activity);
      drainLease = drainedNames.length ? {
        metadata: { annotations: { "paseo.dev/active-workspaces": JSON.stringify(drainedNames) } },
        spec: { renewTime: new Date(fixture.now()).toISOString(), leaseDurationSeconds: 3600 },
      } : undefined;
    },
    onStepDown: () => { oldReady = false; },
  });
  assert.equal(hasReplacementController([oldPod, unchanged], "old", "old-hash"), false);
  assert.equal(hasReplacementController([oldPod, candidate], "old", "old-hash"), true);

  assert.equal(await handoff.begin(), false);
  assert.equal((await next.contend()).held, false);
  assert.equal(oldStreamOpen, true);
  assert.equal(inflightMutations, 1);

  inflightMutations = 0;
  assert.equal(await handoff.settle(), true);
  const protectedNames = activeWorkspaceNamesFromLeases([drainLease], fixture.now());
  assert.equal((await next.contend()).held, true);
  if (!protectedNames.has("workspace-1")) retirementCount += 1;
  assert.equal(retirementCount, 0);
  assert.equal(oldStreamOpen, true);
  assert.equal(oldReady, false);

  oldStreamOpen = false;
  activity.set("workspace-1", { active: 0 });
  assert.deepEqual(activeWorkspaceNames(activity), []);
  drainLease = undefined;
  if (!activeWorkspaceNamesFromLeases(drainLease ? [drainLease] : [], fixture.now()).has("workspace-1")) retirementCount += 1;
  assert.equal(retirementCount, 1);
});

test("expired, malformed, or non-string drain entries do not protect unrelated sandboxes", () => {
  const now = 1_800_000_000_000;
  const leases = [
    { spec: { renewTime: new Date(now - 10_000).toISOString(), leaseDurationSeconds: 1 }, metadata: { annotations: { "paseo.dev/active-workspaces": '["expired"]' } } },
    { spec: { renewTime: new Date(now).toISOString(), leaseDurationSeconds: 60 }, metadata: { annotations: { "paseo.dev/active-workspaces": '{broken' } } },
    { spec: { renewTime: new Date(now).toISOString(), leaseDurationSeconds: 60 }, metadata: { annotations: { "paseo.dev/active-workspaces": '["valid", 4]' } } },
  ];
  assert.deepEqual([...activeWorkspaceNamesFromLeases(leases, now)], ["valid"]);
});
