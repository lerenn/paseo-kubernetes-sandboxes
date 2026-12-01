import assert from "node:assert/strict";
import { test } from "node:test";
import { KubernetesError } from "./kubernetes.mjs";
import { buildPod, label } from "./pod.mjs";
import { createWarmPool } from "./warm-pool.mjs";

test("claims the same Ready UID once, replenishes, and retains assignments across inventory changes and restart", async () => {
  const pods = new Map();
  const removed = [];
  let version = 0;
  const owner = { name: "controller", uid: "owner" };
  const profile = {
    image: "fixture",
    worktree: { claimName: "data", basePath: "/home/paseo/.paseo/worktrees", subPath: "worktrees" },
    trustedSharedProjects: {
      daemonHome: "/home/paseo",
      projects: [{ claimName: "data", basePath: "/projects", subPath: "projects" }],
    },
    warmPoolCount: 1,
    mcpRelay: { upstreamURL: "https://mcp.internal.example/mcp/agents",
      image: "controller-fixture", caSecretName: "mcp-private-ca" },
  };
  const kube = {
    async *listPods(selector) {
      const clauses = selector.split(",").slice(1);
      for (const pod of [...pods.values()]) {
        if (clauses.every((clause) => {
          if (clause.startsWith("!")) return !(clause.slice(1) in pod.metadata.labels);
          const [key, value] = clause.split("=");
          return pod.metadata.labels[key] === value;
        })) yield structuredClone(pod);
      }
    },
    async createPod(pod) {
      assert.ok(slots.has(pod.metadata.name), "the session slot exists before the pod");
      pod.metadata.uid = pod.metadata.name + "-uid";
      pod.metadata.resourceVersion = String(++version);
      pod.status = { phase: "Pending" };
      pods.set(pod.metadata.name, pod);
    },
    async deletePod(pod) {
      const current = pods.get(pod.metadata.name);
      if (current.metadata.resourceVersion !== pod.metadata.resourceVersion) throw new KubernetesError("DELETE", 409);
      pods.delete(pod.metadata.name);
      removed.push(pod.metadata.uid);
    },
    async claimPod(pod, labels, annotations) {
      const current = pods.get(pod.metadata.name);
      if (current.metadata.resourceVersion !== pod.metadata.resourceVersion) throw new KubernetesError("PATCH", 409);
      Object.assign(current.metadata.labels, labels);
      Object.assign(current.metadata.annotations, annotations);
      current.metadata.resourceVersion = String(++version);
      return structuredClone(current);
    },
  };
  const ready = (pod) => { pod.status = { phase: "Running", conditions: [{ type: "Ready", status: "True" }] }; };
  let optional = [];
  const slots = new Set();
  const storage = { async prepareSlot(name) { slots.add(name); }, created() {}, async retire() {} };
  const create = () => createWarmPool({
    kube, owner, storage, selector: "instance", owns: () => true,
    effectiveMounts: (principal, name) => principal === "daemon" && name === "standard" ? optional : [],
  });
  let pool = create();
  const project = { root: "/projects/one" };
  const revision = await pool.publish("daemon", "standard", profile, [project], "a".repeat(64));
  const requested = buildPod("assignment", "daemon", "standard", profile, { root: project.root }, owner, []);
  await pool.tick();
  const [standby] = pods.values();
  const relay = standby.spec.containers.find(({ name }) => name === "mcp-relay");
  assert.deepEqual(relay, requested.spec.containers.find(({ name }) => name === "mcp-relay"));
  assert.deepEqual(relay.readinessProbe.exec.command, [...relay.command, "--probe"]);
  assert.equal(standby.spec.containers[0].volumeMounts.some(({ name }) => name === "mcp-relay"), false);
  assert.match(standby.metadata.name, /^sbx-[0-9a-f]{32}$/);
  pods.delete(standby.metadata.name);
  standby.metadata.name = "sbx-warm-legacy";
  pods.set(standby.metadata.name, standby);
  assert.equal(await pool.claim("daemon", "standard", "assignment", requested, revision), null);
  ready(standby);
  const [first, retry, other] = await Promise.all([
    pool.claim("daemon", "standard", "assignment", requested, revision),
    pool.claim("daemon", "standard", "assignment", requested, revision),
    pool.claim("daemon", "standard", "other", requested, revision),
  ]);
  assert.equal(first.metadata.uid, standby.metadata.uid);
  assert.equal(first.metadata.name, standby.metadata.name);
  assert.equal(retry.metadata.uid, standby.metadata.uid);
  assert.equal(other, null);
  await pool.tick();
  const replenished = [...pods.values()].find((p) => !p.metadata.labels[label.assignment]);
  assert.ok(replenished);
  assert.match(replenished.metadata.name, /^sbx-[0-9a-f]{32}$/);
  ready(replenished);

  pool = create();
  assert.equal((await pool.assigned("daemon", "assignment")).metadata.uid, standby.metadata.uid);
  await assert.rejects(pool.claim("daemon", "standard", "other", requested, revision), /changed or expired/);
  const rotated = await pool.publish("daemon", "standard", profile, [project], "b".repeat(64));
  assert.notEqual(rotated, revision);
  assert.equal(await pool.claim("daemon", "standard", "other", requested, rotated), null);
  await pool.tick();
  assert.deepEqual(removed, [replenished.metadata.uid]);
  const afterRotation = [...pods.values()].find((p) => !p.metadata.labels[label.assignment]);
  ready(afterRotation);
  const changed = await pool.publish("daemon", "standard", profile, [], "b".repeat(64));
  assert.notEqual(changed, rotated);
  await assert.rejects(pool.claim("daemon", "standard", "other", requested, changed), /outside the trusted project inventory/);
  await pool.tick();
  assert.deepEqual(removed, [replenished.metadata.uid, afterRotation.metadata.uid]);
  assert.equal((await pool.assigned("daemon", "assignment")).metadata.uid, standby.metadata.uid);

  const otherRevision = await pool.publish("daemon", "other", profile, [project], "b".repeat(64));
  const otherPrincipalRevision = await pool.publish("other", "standard", profile, [project], "b".repeat(64));
  await pool.tick();
  const byPool = (principal, name) => [...pods.values()].find((pod) =>
    pod.metadata.labels[label.principal] === principal && pod.metadata.labels[label.pool] === name &&
    !pod.metadata.labels[label.assignment]);
  const targeted = byPool("daemon", "standard");
  const unaffected = byPool("daemon", "other");
  const otherPrincipal = byPool("other", "standard");
  ready(targeted);
  optional = [{ claimName: "datasets", subPath: "fixtures", mountPath: "/home/paseo/mounts/fixtures", access: "ro" }];
  await assert.rejects(pool.claim("daemon", "standard", "new", requested, changed), /changed or expired/);
  const updated = await pool.publish("daemon", "standard", profile, [project], "b".repeat(64));
  assert.equal(await pool.claim("daemon", "standard", "new", requested, updated), null);
  await pool.tick();
  const replacement = byPool("daemon", "standard");
  assert.notEqual(replacement.metadata.uid, targeted.metadata.uid);
  assert.deepEqual(replacement.spec.containers[0].volumeMounts.at(-1), {
    name: "optional-0", subPath: "fixtures", mountPath: "/home/paseo/mounts/fixtures", readOnly: true,
  });
  assert.equal(byPool("daemon", "other").metadata.uid, unaffected.metadata.uid);
  assert.equal(byPool("other", "standard").metadata.uid, otherPrincipal.metadata.uid);
  assert.equal(unaffected.metadata.annotations["paseo.dev/pool-revision"], otherRevision);
  assert.equal(otherPrincipal.metadata.annotations["paseo.dev/pool-revision"], otherPrincipalRevision);
  assert.equal((await pool.assigned("daemon", "assignment")).metadata.uid, standby.metadata.uid);
  ready(replacement);
  assert.equal((await pool.claim("daemon", "standard", "new", requested, updated)).metadata.uid, replacement.metadata.uid);
  optional = [];
  await pool.tick();
  assert.equal((await pool.assigned("daemon", "new")).metadata.uid, replacement.metadata.uid);
  assert.ok(!byPool("daemon", "standard").spec.containers[0].volumeMounts.some(({ name }) => name.startsWith("optional-")));
});
