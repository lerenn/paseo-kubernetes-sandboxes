import assert from "node:assert/strict";
import { test } from "node:test";
import { KubernetesError } from "./kubernetes.mjs";
import { buildPod, label } from "./pod.mjs";
import { claimOrCold, createWarmPool, strandedClaims, parseReservations } from "./warm-pool.mjs";

const owner = { name: "controller", uid: "owner" };
const worktree = { claimName: "data", basePath: "/home/paseo/.paseo/worktrees", subPath: "worktrees", pathDepth: 2 };
const repository = { claimName: "data", basePath: "/home/paseo/src", subPath: "src" };
const standard = {
  image: "fixture", worktree, repository, warmPoolCount: 1,
  mcpRelay: { upstreamURL: "https://mcp.internal.example/mcp/agents", image: "controller-fixture", caSecretName: "mcp-private-ca" },
};
const docker = {
  image: "fixture", worktree, repository, warmPoolCount: 1,
  docker: { enabled: true, image: "docker-fixture" },
};
const rev = (c) => c.repeat(64);
const reservation = (n, claimed = false) => ({
  id: String(n).repeat(32).slice(0, 32), root: `/home/paseo/.paseo/worktrees/abcd1234/${String(n).repeat(32).slice(0, 32)}`,
  gitDir: "/home/paseo/src/repo/.git", git: { layout: "linked", admin: String(n).repeat(32).slice(0, 32) }, claimed,
});

const slots = new Set();
const storage = { async prepareSlot(name) { slots.add(name); }, created() {}, async retire(name) { slots.delete(name); } };

function fakeKube() {
  const pods = new Map();
  const removed = [];
  let version = 0;
  return {
    pods, removed,
    async *listPods(selector) {
      const clauses = selector.split(",").slice(1);
      for (const pod of [...pods.values()]) {
        if (clauses.every((clause) => {
          if (clause.startsWith("!")) return !(clause.slice(1) in pod.metadata.labels);
          const [key, value] = clause.split("=");
          return value === undefined ? key in pod.metadata.labels : pod.metadata.labels[key] === value;
        })) yield structuredClone(pod);
      }
    },
    async createPod(pod) {
      pod.metadata.uid = pod.metadata.name + "-uid";
      pod.metadata.resourceVersion = String(++version);
      pod.status = { phase: "Pending" };
      pods.set(pod.metadata.name, structuredClone(pod));
      return pod;
    },
    async deletePod(pod) {
      const current = pods.get(pod.metadata.name);
      if (current.metadata.resourceVersion !== pod.metadata.resourceVersion) throw new KubernetesError("DELETE", 409);
      pods.delete(pod.metadata.name);
      removed.push(pod.metadata.uid);
    },
    async claimPod(pod, labels, annotations) {
      assert.equal(annotations, undefined, "claims change only the assignment label");
      assert.deepEqual(Object.keys(labels), [label.assignment]);
      const current = pods.get(pod.metadata.name);
      if (current.metadata.resourceVersion !== pod.metadata.resourceVersion) throw new KubernetesError("PATCH", 409);
      Object.assign(current.metadata.labels, labels);
      current.metadata.resourceVersion = String(++version);
      return structuredClone(current);
    },
  };
}
const ready = (kube, pod) => {
  kube.pods.get(pod.metadata.name).status = { phase: "Running", conditions: [{ type: "Ready", status: "True" }] };
};
const standbys = (kube, profile = "standard") => [...kube.pods.values()].filter((pod) =>
  pod.metadata.labels[label.pool] === profile && !pod.metadata.labels[label.assignment]);

for (const [name, profile] of [["standard", standard], ["docker", docker]]) {
  test(`${name}: warm pod mounts its reserved checkout exactly like a cold launch and is claimed once`, async () => {
    const kube = fakeKube();
    let optional = [];
    const create = () => createWarmPool({ kube, owner, storage, selector: "instance", owns: () => true, effectiveMounts: () => optional });
    let pool = create();
    const one = reservation(1);
    assert.deepEqual(await pool.publish("daemon", name, profile, [one], rev("a")), [{ id: one.id, state: "starting" }]);
    const [standby] = standbys(kube, name);
    assert.match(standby.metadata.name, /^sbx-[0-9a-f]{32}$/);
    assert.ok(slots.has(standby.metadata.name), "every warm pod is created with its session slot");
    assert.equal(standby.metadata.labels[label.reservation], one.id);
    // The same pod as a cold launch of the reserved checkout, whose admin directory is still parked.
    const cold = buildPod("sbx-cold", "daemon", name, profile, { ...one, git: { ...one.git, parked: true } }, owner);
    // Exact worktree mount in every container that mounts the worktree (main and the Docker sidecar).
    assert.deepEqual(standby.spec.containers.map((c) => [c.name, c.volumeMounts]),
      cold.spec.containers.map((c) => [c.name, c.volumeMounts]));
    for (const container of standby.spec.containers.filter((c) => c.volumeMounts.some(({ name: n }) => n === "worktree"))) {
      assert.deepEqual(container.volumeMounts.find(({ name: n }) => n === "worktree"),
        { name: "worktree", mountPath: one.root, subPath: `worktrees/abcd1234/${one.id}` });
    }
    assert.deepEqual(standby.spec.containers.filter((c) => c.volumeMounts.some(({ name: n }) => n === "worktree"))
      .map((c) => c.name), name === "docker" ? ["main", "docker"] : ["main"]);
    for (const key of Object.keys(cold.metadata.annotations)) {
      assert.equal(standby.metadata.annotations[key], cold.metadata.annotations[key]);
    }

    // Other paths never claim the reserved pod.
    assert.equal(await pool.claim("daemon", name, "elsewhere", { root: reservation(2).root, gitDir: one.gitDir, git: reservation(2).git }), null);
    assert.equal(await pool.claim("daemon", name, "elsewhere", { root: one.root }), null);
    ready(kube, standby);
    const [first, retry, other] = await Promise.all([
      pool.claim("daemon", name, "ws", one),
      pool.claim("daemon", name, "ws", one),
      pool.claim("daemon", name, "other", one),
    ]);
    assert.equal(first.metadata.uid, standby.metadata.uid);
    assert.equal(retry.metadata.uid, standby.metadata.uid);
    assert.equal(other, null);
    assert.deepEqual(first.spec, standby.spec);

    // The consumed reservation is reported and never replaced; a new one replenishes.
    const two = reservation(2);
    assert.deepEqual(await pool.publish("daemon", name, profile, [{ ...one, claimed: true }, two], rev("a")), [
      { id: one.id, state: "assigned" }, { id: two.id, state: "starting" },
    ]);
    const [replenished] = standbys(kube, name);
    assert.equal(replenished.metadata.labels[label.reservation], two.id);

    // Restart keeps assignments and requires a fresh inventory before claiming.
    pool = create();
    assert.equal((await pool.assigned("daemon", "ws")).metadata.uid, standby.metadata.uid);
    assert.equal(await pool.claim("daemon", name, "next", two), null);
    await pool.publish("daemon", name, profile, [two], rev("a"));
    assert.equal(standbys(kube, name)[0].metadata.uid, replenished.metadata.uid);

    // Provider or optional-mount changes replace only unassigned pods.
    await pool.publish("daemon", name, profile, [two], rev("b"));
    assert.ok(kube.removed.includes(replenished.metadata.uid));
    const rotated = standbys(kube, name)[0];
    if (name === "standard") {
      optional = [{ claimName: "datasets", subPath: "fixtures", mountPath: "/home/paseo/mounts/fixtures", access: "ro" }];
      assert.equal(await pool.claim("daemon", name, "next", two), null);
      await pool.tick();
      assert.ok(kube.removed.includes(rotated.metadata.uid));
      const withOptional = standbys(kube, name)[0];
      assert.deepEqual(withOptional.spec.containers[0].volumeMounts.at(-1), {
        name: "optional-0", subPath: "fixtures", mountPath: "/home/paseo/mounts/fixtures", readOnly: true,
      });
      assert.equal((await pool.claim("daemon", name, "next", two)).metadata.uid, withOptional.metadata.uid);
    }
    assert.equal((await pool.assigned("daemon", "ws")).metadata.uid, standby.metadata.uid);
    assert.ok(!kube.removed.includes(standby.metadata.uid));
  });
}

test("retires dropped reservations and migrates unreserved standbys, keeping claimed checkouts cold", async () => {
  const kube = fakeKube();
  const pool = createWarmPool({ kube, owner, storage, selector: "instance", owns: () => true });
  // A pre-reservation standby (the previous broad-mount Standard pool) has no reservation label.
  const legacy = buildPod("sbx-" + "e".repeat(32), "daemon", "standard", standard, { root: "/", git: { layout: "none" } }, owner, []);
  legacy.metadata.labels[label.pool] = "standard";
  await kube.createPod(legacy);
  const one = reservation(1);
  await pool.publish("daemon", "standard", standard, [one], rev("a"));
  assert.ok(kube.removed.includes(legacy.metadata.uid));
  const [standby] = standbys(kube);
  // A claimed checkout keeps its pod for the launch; once dropped, the unassigned pod is removed.
  await pool.publish("daemon", "standard", standard, [{ ...one, claimed: true }], rev("a"));
  assert.equal(standbys(kube)[0].metadata.uid, standby.metadata.uid);
  await pool.publish("daemon", "standard", standard, [], rev("a"));
  assert.deepEqual(standbys(kube), []);
  // A claimed reservation without a pod is never created; the launch starts cold.
  await pool.publish("daemon", "standard", standard, [reservation(3, true)], rev("a"));
  assert.deepEqual(standbys(kube), []);
});

test("rejects reservations outside the profile volumes or beyond warmPoolCount", async () => {
  const kube = fakeKube();
  const pool = createWarmPool({ kube, owner, storage, selector: "instance", owns: () => true });
  await assert.rejects(pool.publish("daemon", "standard", standard, [reservation(1), reservation(2)], rev("a")), /warmPoolCount/);
  await assert.rejects(pool.publish("daemon", "standard", standard,
    [{ ...reservation(1), root: "/home/paseo/.paseo/worktrees/abcd1234" }], rev("a")), /depth/);
  await assert.rejects(pool.publish("daemon", "standard", standard,
    [{ ...reservation(1), gitDir: "/etc/.git" }], rev("a")), /volume base path/);
  await assert.rejects(pool.publish("daemon", "standard", standard, [reservation(1)], "bad"), /provider revision/);
  assert.throws(() => parseReservations([{ ...reservation(1), id: "../x" }], 1), /Invalid/);
  assert.throws(() => parseReservations([reservation(1), { ...reservation(2), root: reservation(1).root, claimed: true }], 1), /distinct/);
  assert.equal(kube.pods.size, 0);
});

test("a Kubernetes failure while creating keeps the valid inventory and the pods already created", async () => {
  const kube = fakeKube();
  const create = kube.createPod;
  let fail = true;
  kube.createPod = async (pod) => {
    if (kube.pods.size >= 1 && fail) throw new KubernetesError("POST", 403);
    return create(pod);
  };
  const pool = createWarmPool({ kube, owner, storage, selector: "instance", owns: () => true });
  const profile = { ...standard, warmPoolCount: 2 };
  await assert.rejects(pool.publish("daemon", "standard", profile, [reservation(1), reservation(2)], rev("a")));
  const [first] = standbys(kube);
  assert.ok(first);
  fail = false;
  await pool.tick();
  assert.equal(standbys(kube).length, 2);
  assert.ok(!kube.removed.includes(first.metadata.uid));
  ready(kube, first);
  const claimed = await pool.claim("daemon", "standard", "ws", { root: first.metadata.annotations["paseo.dev/worktree"], gitDir: reservation(1).gitDir, git: reservation(1).git });
  assert.equal(claimed.metadata.uid, first.metadata.uid);
});

test("a failed warm claim falls back to a cold start unless the claim already landed", async () => {
  const logs = [];
  const log = (...args) => logs.push(args.join(" "));
  const failing = (assigned) => ({
    async claim() { throw new Error("API server unavailable"); },
    async assigned() { return assigned; },
  });
  assert.equal(await claimOrCold(failing(null), "daemon", "standard", "sbx-a", {}, log), null);
  const landed = { metadata: { name: "sbx-" + "1".repeat(32) } };
  assert.equal(await claimOrCold(failing(landed), "daemon", "standard", "sbx-a", {}, log), landed);
  assert.match(logs[0], /Warm claim failed; starting a cold sandbox\. API server unavailable/);
  const warm = { metadata: { name: "sbx-" + "2".repeat(32) } };
  assert.equal(await claimOrCold({ async claim() { return warm; } }, "daemon", "standard", "sbx-a", {}, log), warm);
  await assert.rejects(claimOrCold({ async claim() { throw new Error("x"); }, async assigned() { throw new Error("down"); } },
    "daemon", "standard", "sbx-a", {}, log), /down/);
});

test("a warm pod claimed after its workspace's cold pod started is stranded and only that pod", () => {
  const pod = (name, labels = {}, extra = {}) => ({ metadata: { name, labels, ...extra } });
  const workspace = "sbx-" + "a".repeat(32);
  const cold = pod(workspace);
  const stranded = pod("sbx-" + "1".repeat(32), { [label.pool]: "standard", [label.assignment]: workspace });
  const inUse = pod("sbx-" + "2".repeat(32), { [label.pool]: "standard", [label.assignment]: "sbx-" + "b".repeat(32) });
  const unclaimed = pod("sbx-" + "3".repeat(32), { [label.pool]: "standard" });
  const leaving = pod("sbx-" + "4".repeat(32), { [label.pool]: "standard", [label.assignment]: workspace }, { deletionTimestamp: "now" });
  assert.deepEqual(strandedClaims([cold, stranded, inUse, unclaimed, leaving]), [stranded]);
  assert.deepEqual(strandedClaims([stranded, inUse]), []);
});

test("a claim that carries newer provider credentials than its warm pod falls back cold", async () => {
  const kube = fakeKube();
  const pool = createWarmPool({ kube, owner, storage, selector: "instance", owns: () => true });
  const one = reservation(1);
  // The warm pod is built from provider revision "a".
  await pool.publish("daemon", "standard", standard, [one], rev("a"));
  const [warm] = standbys(kube);
  ready(kube, warm);
  const paths = { root: one.root, gitDir: one.gitDir, git: one.git };
  // The daemon refreshed its credentials (revision "b") before the plugin's next publish.
  assert.equal(await pool.claim("daemon", "standard", "sbx-" + "a".repeat(32), paths, rev("b")), null);
  assert.equal(standbys(kube).length, 1, "the stale warm pod stays unclaimed and is replaced on the next publish");
  const logs = [];
  assert.equal(await claimOrCold(pool, "daemon", "standard", "sbx-" + "a".repeat(32), paths, (...args) => logs.push(args), rev("b")), null);
  assert.deepEqual(logs, [], "a stale pod is a normal miss, not an error");
  // A launch with the matching revision, or with none (an older plugin), still takes the warm pod.
  const claimed = await pool.claim("daemon", "standard", "sbx-" + "b".repeat(32), paths, rev("a"));
  assert.equal(claimed.metadata.uid, warm.metadata.uid);
  await pool.publish("daemon", "standard", standard, [reservation(2)], rev("a"));
  const [next] = standbys(kube);
  ready(kube, next);
  const legacy = await pool.claim("daemon", "standard", "sbx-" + "c".repeat(32),
    { root: reservation(2).root, gitDir: reservation(2).gitDir, git: reservation(2).git });
  assert.equal(legacy.metadata.uid, next.metadata.uid);
});
