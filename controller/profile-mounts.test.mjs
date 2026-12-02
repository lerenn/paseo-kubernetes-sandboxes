import assert from "node:assert/strict";
import { test } from "node:test";
import { createPolicy, podProfileRevision, profileRevision } from "./policy.mjs";
import { buildPod, requiredProfileMounts } from "./pod.mjs";
import { createMountSelections } from "./profile-mounts.mjs";

const sample = { claimName: "datasets", subPath: "samples/v1", mountPath: "/home/paseo/mounts/samples" };
const fixture = () => ({
  profiles: {
    standard: {
      image: "fixture",
      worktree: { claimName: "data", basePath: "/worktrees", subPath: "trees", pathDepth: 1 },
      sharedHome: { claimName: "home", mounts: [{ subPath: ".paseo-sandbox/credentials/.codex/auth.json", mountPath: "/home/paseo/.codex/auth.json", access: "ro" }] },
      podSpec: { volumes: [{ name: "session-state", persistentVolumeClaim: { claimName: "session-state" } }] },
      container: { volumeMounts: [{ name: "session-state", mountPath: "/home/paseo/.paseo" }] },
      optionalMounts: { sample },
    },
    other: { image: "fixture", worktree: { claimName: "other", basePath: "/worktrees" }, optionalMounts: { sample } },
  },
  principals: {
    alice: { gatewayIdentity: "gateway.test", profiles: ["standard", "other"], mountEditors: ["standard"] },
    bob: { gatewayIdentity: "gateway.test", profiles: ["standard"] },
  },
});

test("installation policies constrain sources, access and overlapping destinations", () => {
  for (const change of [
    { subPath: "../escape" }, { subPath: "/samples" }, { subPath: "samples//one" },
    { subPath: "samples/.ssh" }, { subPath: "samples/credentials" }, { access: "write" }, { access: null }, { subPath: "samples/identity.pem" },
    { claimName: "data" }, { claimName: "session-state" }, { claimName: "home" },
    { mountPath: "/home/paseo/.paseo/projects" }, { mountPath: "/etc/sample" },
    { mountPath: "/home/paseo/mounts/../.paseo" }, { mountPath: "/home/paseo/mounts" },
  ]) {
    const config = fixture();
    config.profiles.standard.optionalMounts = { sample: { ...sample, ...change } };
    assert.throws(() => createPolicy(config), /Optional mounts/);
  }
  const config = fixture();
  config.profiles.standard.optionalMounts = {
    sample, extra: { ...sample, subPath: "samples/v1/more", mountPath: "/home/paseo/mounts/other" },
  };
  assert.throws(() => createPolicy(config), /disjoint/);
  config.profiles.standard.optionalMounts.extra = {
    ...sample, subPath: "other", mountPath: sample.mountPath + "/nested",
  };
  assert.throws(() => createPolicy(config), /disjoint/);
  config.profiles.standard.optionalMounts = {
    sample: { ...sample, subPath: "samples/credentials", allowSensitive: true },
  };
  assert.doesNotThrow(() => createPolicy(config));
  config.profiles.standard.docker = { enabled: true, image: "docker" };
  config.profiles.docker = config.profiles.standard;
  delete config.profiles.standard;
  config.principals.alice = { gatewayIdentity: "gateway.test", profiles: ["docker"] };
  config.principals.bob = { gatewayIdentity: "gateway.test", profiles: ["docker"] };
  assert.throws(() => createPolicy(config), /non-Docker/);
});

test("only explicit grants and current approved revisions can edit persisted selections", async () => {
  let records = {};
  let unavailable = false;
  const config = fixture();
  const storage = {
    load: async () => records,
    save: async (value) => {
      if (unavailable) throw new Error("storage unavailable");
      records = value;
    },
  };
  const selections = await createMountSelections({ policy: createPolicy(config), ...storage });
  const [option] = selections.available("alice", "standard");
  assert.equal(option.access, "ro");
  assert.equal(option.enabled, false);
  assert.throws(() => selections.available("bob", "other"), { status: 403 });
  const update = { id: "sample", revision: option.revision, enabled: true };
  await assert.rejects(selections.set("bob", "standard", update), { status: 403 });
  await assert.rejects(selections.set("alice", "other", update), { status: 403 });
  await assert.rejects(selections.set("alice", "standard", { ...update, id: "session-state" }), { status: 400 });
  await assert.rejects(selections.set("alice", "standard", { ...update, subPath: "../escape" }), { status: 400 });
  await assert.rejects(selections.set("alice", "standard", { ...update, revision: "0".repeat(64) }), { status: 409 });

  await selections.set("alice", "standard", update);
  const optional = selections.effective("alice", "standard");
  assert.deepEqual(optional, [{ ...sample, access: "ro" }]);
  assert.deepEqual(selections.effective("bob", "standard"), []);
  assert.deepEqual(selections.effective("alice", "other"), []);
  const profile = config.profiles.standard;
  const assigned = buildPod("assigned", "alice", "standard", profile, { root: "/worktrees/one", git: { layout: "none" } }, { name: "backend" });
  const recreated = buildPod("assigned", "alice", "standard", profile, { root: "/worktrees/one", git: { layout: "none" } }, { name: "backend" }, undefined, optional);
  assert.deepEqual(assigned.metadata.annotations, recreated.metadata.annotations);
  const { optionalMounts, ...legacy } = profile;
  assert.equal(profileRevision(legacy), podProfileRevision(profile));
  assert.deepEqual(recreated.spec.containers[0].volumeMounts.at(-1), {
    name: "optional-0", subPath: sample.subPath, mountPath: sample.mountPath, readOnly: true,
  });
  assert.equal(recreated.spec.volumes.at(-1).persistentVolumeClaim.readOnly, true);
  assert.deepEqual(requiredProfileMounts(profile).map(({ label, access }) => [label, access]), [
    ["Worktree", "rw"], ["session-state", "rw"], ["shared-home", "ro"],
  ]);
  assert.equal(assigned.spec.containers[0].volumeMounts.length + 1, recreated.spec.containers[0].volumeMounts.length);

  const restarted = await createMountSelections({ policy: createPolicy(config), ...storage });
  assert.deepEqual(restarted.effective("alice", "standard"), optional);
  const changed = fixture();
  changed.profiles.standard.optionalMounts.sample = { ...sample, access: "rw" };
  const afterPolicyEdit = await createMountSelections({ policy: createPolicy(changed), ...storage });
  assert.deepEqual(afterPolicyEdit.effective("alice", "standard"), []);
  unavailable = true;
  await assert.rejects(restarted.set("alice", "standard", { ...update, enabled: false }), /storage unavailable/);
  assert.deepEqual(restarted.effective("alice", "standard"), optional);
  unavailable = false;
  await restarted.set("alice", "standard", { ...update, enabled: false });
  assert.deepEqual(restarted.effective("alice", "standard"), []);
});
