import assert from "node:assert/strict";
import { test } from "node:test";
import { KubernetesError } from "./kubernetes.mjs";
import { buildPod, label } from "./pod.mjs";
import { claimOrCold, createReporter, createWarmPool, discardReasons, strandedClaims, parseReservations } from "./warm-pool.mjs";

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

// Every discard and skip is one JSON line and, except a launch's skipped candidates, one Event.
function recorder() {
  const lines = [];
  const events = [];
  const report = createReporter({
    log: (line) => lines.push(JSON.parse(line)),
    event: async (pod, reason, message) => { events.push({ pod: pod?.metadata.name ?? "(controller)", reason, message }); },
  });
  const reasons = (action = "discarded") => lines.filter((line) => line.action === action).map(({ reason, detail }) => detail ? `${reason}: ${detail}` : reason);
  return { report, lines, events, reasons };
}
const withClock = async (offsetMs, run) => {
  const now = Date.now;
  Date.now = () => now() + offsetMs;
  try { return await run(); } finally { Date.now = now; }
};

test("each discarded warm pod says why: reservation, inventory, liveness, checkout and the revision component", async () => {
  const kube = fakeKube();
  const r = recorder();
  let optional = [];
  const pool = createWarmPool({ kube, owner, storage, selector: "instance", owns: () => true, effectiveMounts: () => optional, report: r.report });
  const one = reservation(1);
  const publish = (profile, reservations, revision = rev("a")) => pool.publish("daemon", "standard", profile, reservations, revision);

  // A standby from before reservations, then a reservation dropped by the daemon.
  const legacy = buildPod("sbx-" + "e".repeat(32), "daemon", "standard", standard, { root: "/", git: { layout: "none" } }, owner, []);
  legacy.metadata.labels[label.pool] = "standard";
  await kube.createPod(legacy);
  await publish(standard, [one]);
  await publish(standard, []);
  assert.deepEqual(r.reasons(), ["reservation-gone", "reservation-gone"]);

  // Each component of the pod revision is named, and the daemon is told which reservation was replaced.
  await publish(standard, [one]);
  assert.deepEqual(await publish(standard, [one], rev("b")),
    [{ id: one.id, state: "starting", replaced: { reason: "revision-mismatch", detail: "credentials/provider files changed" } }]);
  await publish({ ...standard, image: "fixture-2" }, [one], rev("b"));
  optional = [{ claimName: "datasets", subPath: "fixtures", mountPath: "/home/paseo/mounts/fixtures", access: "ro" }];
  await publish({ ...standard, image: "fixture-2" }, [one], rev("b"));
  assert.deepEqual(r.reasons().slice(2), [
    "revision-mismatch: credentials/provider files changed", "revision-mismatch: profile changed", "revision-mismatch: optional mounts changed",
  ]);
  const profile = { ...standard, image: "fixture-2" };

  // A pod built by a controller without component annotations.
  const [current] = standbys(kube);
  for (const key of ["paseo.dev/rev-profile", "paseo.dev/rev-credentials", "paseo.dev/rev-mounts", "paseo.dev/rev-shape"]) {
    delete kube.pods.get(current.metadata.name).metadata.annotations[key];
  }
  kube.pods.get(current.metadata.name).metadata.annotations["paseo.dev/pool-revision"] = "old";
  await publish(profile, [one], rev("b"));
  assert.equal(r.reasons().at(-1), "revision-mismatch: built by an older controller");

  // A failed or evicted pod, and a pod built for another checkout under the same reservation.
  kube.pods.get(standbys(kube)[0].metadata.name).status = { phase: "Failed", reason: "Evicted" };
  await publish(profile, [one], rev("b"));
  assert.equal(r.reasons().at(-1), "pod-not-live: Failed/Evicted");
  const moved = { ...one, root: reservation(2).root };
  await publish(profile, [moved], rev("b"));
  assert.equal(r.reasons().at(-1), "checkout-mismatch: worktree");

  // An invalid inventory retires the profile's warm pods at once, with the validation error.
  await assert.rejects(publish(profile, [moved, reservation(3), reservation(4)], rev("b")), /warmPoolCount/);
  assert.equal(r.reasons().at(-1), "inventory-invalid: More unclaimed reservations than the profile's warmPoolCount.");
  assert.deepEqual(standbys(kube), []);

  // An inventory the daemon stopped refreshing.
  await publish(profile, [moved], rev("b"));
  await withClock(31_000, () => pool.tick());
  assert.equal(r.reasons().at(-1), "inventory-expired");

  // Each discard is also an Event on its pod.
  assert.equal(r.events.length, r.reasons().length);
  assert.ok(r.events.every(({ reason, pod }) => reason === "WarmPodDiscarded" && pod.startsWith("sbx-")));
  assert.match(r.events.at(-1).message, /Reason: inventory-expired\./);
});

test("after a restart, warm pods with no inventory are discarded once the startup grace ends", async () => {
  const kube = fakeKube();
  await createWarmPool({ kube, owner, storage, selector: "instance", owns: () => true, report: recorder().report })
    .publish("daemon", "standard", standard, [reservation(1)], rev("a"));
  const r = recorder();
  const restarted = createWarmPool({ kube, owner, storage, selector: "instance", owns: () => true, report: r.report });
  await restarted.tick();
  assert.deepEqual(r.reasons(), [], "kept during the grace period");
  await withClock(31_000, () => restarted.tick());
  assert.deepEqual(r.reasons(), ["no-inventory-after-restart"]);
});

test("a launch that starts cold logs each skipped candidate and one cold-start summary on the controller", async () => {
  const kube = fakeKube();
  const r = recorder();
  const pool = createWarmPool({ kube, owner, storage, selector: "instance", owns: () => true, report: r.report });
  const one = reservation(1);
  const paths = { root: one.root, gitDir: one.gitDir, git: one.git };
  const summaries = [];
  const claim = (workspace, claimPaths, revision) =>
    pool.claim("daemon", "standard", workspace, claimPaths, revision, (summary) => summaries.push(summary));

  assert.equal(await claim("sbx-a", paths), null);
  await pool.publish("daemon", "standard", standard, [one], rev("a"));
  ready(kube, standbys(kube)[0]);
  // Credentials changed since the warm pod was built.
  assert.equal(await claim("sbx-b", paths, rev("b")), null);
  // Another checkout than the one reserved.
  assert.equal(await claim("sbx-c", { root: reservation(2).root, gitDir: one.gitDir, git: reservation(2).git }), null);
  assert.deepEqual(summaries, [
    "the Paseo daemon has not published a warm pool since the controller started",
    "the warm pod was built before its credentials/provider files changed",
    "no warm pod was built for this checkout",
  ]);
  assert.deepEqual(r.reasons("skipped"), ["revision-mismatch: credentials/provider files changed", "checkout-mismatch: worktree, git-admin"]);
  assert.deepEqual(r.lines.filter(({ action }) => action === "cold-start").map(({ msg }) => msg), summaries.map((s) => `cold start: ${s}`));
  // Skipped candidates are only logged; each cold start is one Event on the controller's Deployment.
  assert.deepEqual(r.events.map(({ pod, reason }) => [pod, reason]), Array(3).fill(["(controller)", "ColdStart"]));
  // A claimed warm pod is not a cold start.
  assert.ok(await claim("sbx-d", paths, rev("a")));
  assert.equal(summaries.length, 3);
  // A claim that throws reports the failure as the cold reason.
  const failed = [];
  await claimOrCold({ async claim() { throw new Error("API down"); }, async assigned() { return null; } },
    "daemon", "standard", "sbx-e", paths, () => {}, undefined, (summary) => failed.push(summary));
  assert.deepEqual(failed, ["the warm claim failed (API down)"]);
});

test("controller deletes say why, and no record or annotation carries a secret or a path beyond the pod's own", async () => {
  const r = recorder();
  const pod = buildPod("sbx-" + "1".repeat(32), "daemon", "standard", standard, reservation(1), owner);
  for (const [reason, detail] of [["idle-timeout", "30 min"], ["stranded-claim", "workspace pod sbx-a"], ["deleted-by-request"]]) {
    r.report.pod(pod, reason, detail, "deleted");
  }
  assert.deepEqual(r.lines.map(({ reason }) => reason), ["idle-timeout", "stranded-claim", "deleted-by-request"]);
  assert.ok(r.events.every(({ reason }) => reason === "SandboxDeleted"));
  assert.ok(["idle-timeout", "stranded-claim", "deleted-by-request"].every((reason) => discardReasons.includes(reason)));

  // A full run through the pool: the records carry only names, ids, reasons and details.
  const kube = fakeKube();
  const pool = createWarmPool({ kube, owner, storage, selector: "instance", owns: () => true, report: r.report });
  const secret = rev("f");
  await pool.publish("daemon", "standard", standard, [reservation(1)], secret);
  await pool.publish("daemon", "standard", standard, [reservation(1)], rev("a"));
  await pool.claim("daemon", "standard", "sbx-z", { root: reservation(2).root, gitDir: reservation(1).gitDir, git: reservation(2).git }, secret);
  for (const line of r.lines) {
    assert.deepEqual(Object.keys(line).filter((key) => !["msg", "action", "pod", "profile", "principal", "reservation", "reason", "detail", "workspace", "summary"].includes(key)), []);
    assert.doesNotMatch(JSON.stringify(line), /\/home\/|[0-9a-f]{40}/, JSON.stringify(line));
  }
  for (const event of r.events) assert.doesNotMatch(event.message, /\/home\/|[0-9a-f]{40}/);
  // Component annotations are short digests, never the provider revision itself.
  const annotations = standbys(kube)[0].metadata.annotations;
  assert.match(annotations["paseo.dev/rev-credentials"], /^[0-9a-f]{16}$/);
  assert.ok(!secret.startsWith(annotations["paseo.dev/rev-credentials"]));
});

test("a warm claim logs no skipped candidates; a cold one names this checkout's own pod", async () => {
  const kube = fakeKube();
  const r = recorder();
  const pool = createWarmPool({ kube, owner, storage, selector: "instance", owns: () => true, report: r.report });
  const profile = { ...standard, warmPoolCount: 3 };
  const [a, b, c] = [reservation(1), reservation(2), reservation(3)];
  await pool.publish("daemon", "standard", profile, [a, b, c], rev("a"));
  for (const pod of standbys(kube)) ready(kube, pod);
  const paths = (x) => ({ root: x.root, gitDir: x.gitDir, git: x.git });
  // C is listed after A and B: claiming it is warm, with nothing skipped.
  assert.ok(await pool.claim("daemon", "standard", "sbx-c", paths(c)));
  assert.deepEqual(r.lines.filter(({ action }) => action === "skipped" || action === "cold-start"), []);

  // A's pod is terminating: its own pod explains the miss, whatever other pods are listed.
  const summaries = [];
  const [podA] = standbys(kube).filter((pod) => pod.metadata.labels[label.reservation] === a.id);
  kube.pods.get(podA.metadata.name).metadata.deletionTimestamp = "now";
  assert.equal(await pool.claim("daemon", "standard", "sbx-a", paths(a), undefined, (s) => summaries.push(s)), null);
  assert.deepEqual(summaries, ["the pod is not running (deleting)"]);
  // A checkout without a pod: no warm pod was built for it, even though B's pod is listed.
  kube.pods.get(podA.metadata.name).metadata.deletionTimestamp = undefined;
  delete kube.pods.get(podA.metadata.name).metadata.deletionTimestamp;
  assert.equal(await pool.claim("daemon", "standard", "sbx-x", paths(reservation(4)), undefined, (s) => summaries.push(s)), null);
  assert.equal(summaries.at(-1), "no warm pod was built for this checkout");

  // Another launch took the pod between the list and the claim.
  const claimPod = kube.claimPod;
  kube.claimPod = async () => { throw new KubernetesError("PATCH", 409); };
  assert.equal(await pool.claim("daemon", "standard", "sbx-b", paths(b), undefined, (s) => summaries.push(s)), null);
  assert.equal(summaries.at(-1), "another launch claimed the warm pod");
  // A claim that fails is a cold start on the controller too, with the candidates it skipped.
  kube.claimPod = async () => { throw new KubernetesError("PATCH", 403); };
  const before = r.lines.length;
  const failed = [];
  assert.equal(await claimOrCold(pool, "daemon", "standard", "sbx-b", paths(b), () => {}, undefined, (s) => failed.push(s)), null);
  assert.equal(failed.length, 1);
  const added = r.lines.slice(before);
  assert.equal(added.at(-1).action, "cold-start");
  assert.match(added.at(-1).summary, /^the warm claim failed/);
  assert.ok(added.some(({ action }) => action === "skipped"), "skipped candidates are logged before the failure");
  assert.equal(r.events.at(-1).reason, "ColdStart");
  kube.claimPod = claimPod;
});

test("replacements are reported to the daemon once, only when a new pod exists, and a pod already gone is not reported", async () => {
  const kube = fakeKube();
  const r = recorder();
  let optional = [];
  const pool = createWarmPool({ kube, owner, storage, selector: "instance", owns: () => true, effectiveMounts: () => optional, report: r.report });
  const one = reservation(1);
  await pool.publish("daemon", "standard", standard, [one], rev("a"));
  // Discarded and rebuilt by the tick: reported on the next publish, then not again.
  optional = [{ claimName: "datasets", subPath: "fixtures", mountPath: "/home/paseo/mounts/fixtures", access: "ro" }];
  await pool.tick();
  assert.deepEqual((await pool.publish("daemon", "standard", standard, [one], rev("a")))[0].replaced,
    { reason: "revision-mismatch", detail: "optional mounts changed" });
  assert.equal((await pool.publish("daemon", "standard", standard, [one], rev("a")))[0].replaced, undefined);
  // A claimed reservation's unassigned pod is discarded without a replacement: not "replaced".
  const states = await pool.publish("daemon", "standard", standard, [{ ...one, claimed: true }], rev("b"));
  assert.equal(states[0].replaced, undefined);
  assert.equal(r.reasons().at(-1), "revision-mismatch: credentials/provider files changed");
  // A pod someone else deleted between the list and the delete (404) is not reported.
  await pool.publish("daemon", "standard", standard, [reservation(2)], rev("b"));
  const count = r.lines.length;
  kube.deletePod = async () => null;
  await pool.publish("daemon", "standard", standard, [reservation(3)], rev("b"));
  assert.equal(r.lines.length, count);
});

test("a launch whose SSH files differ from its warm pod's starts cold and says so", async () => {
  const kube = fakeKube();
  const r = recorder();
  const pool = createWarmPool({ kube, owner, storage, selector: "instance", owns: () => true, report: r.report });
  const profile = { ...standard,
    sharedHome: { claimName: "data", mounts: [{ subPath: ".gitconfig", mountPath: "/home/paseo/.gitconfig", access: "ro" }] },
    ssh: { path: ".ssh", hosts: ["github.com"], gitConfigMap: "standard-sandbox-git" } };
  const one = reservation(1);
  await pool.publish("daemon", "standard", profile, [one], rev("a"), ["id_ed25519", "known_hosts"]);
  ready(kube, standbys(kube)[0]);
  const summaries = [];
  const paths = { root: one.root, gitDir: one.gitDir, git: one.git };
  assert.equal(await pool.claim("daemon", "standard", "sbx-a", { ...paths, ssh: ["id_rsa", "known_hosts"] }, rev("a"),
    (s) => summaries.push(s)), null);
  assert.deepEqual(summaries, ["the warm pod was built with other SSH files"]);
  assert.deepEqual(r.reasons("skipped"), ["checkout-mismatch: ssh-files"]);
  // The same files claim it.
  assert.ok(await pool.claim("daemon", "standard", "sbx-b", { ...paths, ssh: ["known_hosts", "id_ed25519"] }, rev("a")));
});

test("a launch whose submodules differ from its warm pod's starts cold and says so", async () => {
  const kube = fakeKube();
  const r = recorder();
  const pool = createWarmPool({ kube, owner, storage, selector: "instance", owns: () => true, report: r.report });
  const one = reservation(1);
  await pool.publish("daemon", "standard", standard, [one], rev("a"));
  ready(kube, standbys(kube)[0]);
  const summaries = [];
  const git = { ...one.git, submodules: [{ module: "s0", admin: one.git.admin }] };
  assert.equal(await pool.claim("daemon", "standard", "sbx-a", { root: one.root, gitDir: one.gitDir, git }, rev("a"),
    (s) => summaries.push(s)), null);
  assert.deepEqual(summaries, ["the warm pod was built with other submodule mounts"]);
  assert.deepEqual(r.reasons("skipped"), ["checkout-mismatch: git-submodules"]);
});
