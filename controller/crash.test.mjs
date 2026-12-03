import assert from "node:assert/strict";
import { test } from "node:test";
import { createCrashTracker, describeFailure, podFailure } from "./crash.mjs";

const pod = (status, extra = {}) => ({
  metadata: { name: "sbx-a", uid: "u1", ...extra.metadata },
  spec: { containers: [{ name: "main", resources: { limits: { memory: "6Gi" } } }, { name: "docker" }] },
  status,
});
const running = { phase: "Running", containerStatuses: [{ name: "main", state: { running: {} } }, { name: "docker", state: { running: {} } }] };

test("a pod is dead when it failed, was evicted, or any container stopped; alive or deleting pods are not", () => {
  assert.equal(podFailure(pod(running)), undefined);
  assert.equal(podFailure(pod({ phase: "Pending" })), undefined);
  // OOM in main, with the limit that was hit.
  const oom = pod({ phase: "Running", containerStatuses: [
    { name: "main", state: { terminated: { reason: "OOMKilled", exitCode: 137, finishedAt: "2026-12-02T15:00:00Z" } } },
    { name: "docker", state: { running: {} } },
  ] });
  assert.deepEqual(podFailure(oom), { container: "main", reason: "OOMKilled", exitCode: 137, finishedAt: "2026-12-02T15:00:00Z", limit: "6Gi" });
  assert.equal(describeFailure(podFailure(oom)), "OOMKilled in main (limit 6Gi)");
  // An OOM kill the runtime missed: SIGKILL's exit code in a container with a memory limit.
  const missed = pod({ phase: "Running", containerStatuses: [{ name: "main", state: { terminated: { reason: "Error", exitCode: 137 } } }] });
  assert.equal(podFailure(missed).likelyOOM, true);
  assert.equal(describeFailure(podFailure(missed)), "Killed in main (exit code 137, likely out of memory; limit 6Gi)");
  // A sidecar that exited, while main still runs.
  const sidecar = pod({ phase: "Running", containerStatuses: [
    { name: "main", state: { running: {} } }, { name: "docker", state: { terminated: { reason: "Error", exitCode: 1 } } },
  ] });
  assert.equal(describeFailure(podFailure(sidecar)), "Error in docker (exit code 1)");
  // main exiting normally is still the end of the sandbox.
  const completed = pod({ phase: "Succeeded", containerStatuses: [{ name: "main", state: { terminated: { reason: "Completed", exitCode: 0 } } }] });
  assert.equal(describeFailure(podFailure(completed)), "Completed in main (exit code 0)");
  // Evicted: the pod failed with no container termination recorded.
  const evicted = pod({ phase: "Failed", reason: "Evicted", message: "The node was low on resource: memory." });
  assert.deepEqual(podFailure(evicted), { reason: "Evicted", message: "The node was low on resource: memory." });
  assert.equal(describeFailure(podFailure(evicted)), "Evicted: The node was low on resource: memory.");
  // A real eviction: the kubelet killed the containers after marking the pod; the pod's reason wins.
  const killed = pod({ phase: "Failed", reason: "Evicted", message: "The node was low on resource: memory.",
    containerStatuses: [{ name: "main", state: { terminated: { reason: "Error", exitCode: 137 } } }] });
  assert.equal(describeFailure(podFailure(killed)), "Evicted: The node was low on resource: memory.");
  // A failed init container, which kept the app containers from starting.
  const init = pod({ phase: "Failed", initContainerStatuses: [{ name: "setup", state: { terminated: { reason: "Error", exitCode: 2 } } }],
    containerStatuses: [{ name: "main", state: { waiting: { reason: "PodInitializing" } } }] });
  assert.equal(describeFailure(podFailure(init)), "Error in setup (exit code 2)");
  // Already being deleted: the normal stop path owns it.
  assert.equal(podFailure(pod(oom.status, { metadata: { deletionTimestamp: "now" } })), undefined);
});

test("a dead pod is replaced once; a replacement that dies within the window is kept and explained", () => {
  let clock = 0;
  const crashes = createCrashTracker({ windowMs: 10 * 60_000, retentionMs: 30 * 60_000, now: () => clock });
  const oom = { container: "main", reason: "OOMKilled", exitCode: 137, limit: "6Gi" };
  assert.equal(crashes.died("ws", "u1", oom), "replace");
  // The same pod seen again (the sweep, then a launch) is the same decision, not a new crash.
  assert.equal(crashes.died("ws", "u1", oom), "replace");
  assert.equal(crashes.last("ws").reason, "OOMKilled");
  // The first launch served by the new pod reports what it replaced, once.
  clock = 60_000;
  assert.deepEqual(crashes.replaced("ws"), oom);
  assert.equal(crashes.replaced("ws"), undefined);
  // Told already (the launch that found the dead pod said so): the replacement doesn't repeat it,
  // but its crash-loop window still starts.
  const told = createCrashTracker({ now: () => clock });
  told.died("w2", "x1", oom);
  told.told("w2");
  assert.equal(told.replaced("w2"), undefined);
  clock += 60_000;
  assert.equal(told.died("w2", "x2", oom), "looped");
  // A crash found by the sweep and launched days later is not reported as just replaced.
  const old = createCrashTracker({ now: () => clock, retentionMs: 30 * 60_000 });
  old.died("w3", "y1", oom);
  clock += 2 * 24 * 3_600_000;
  assert.equal(old.replaced("w3"), undefined);
  clock = 60_000;
  // The replacement dies 4 minutes later: kept, with a clear message.
  clock += 4 * 60_000;
  assert.equal(crashes.died("ws", "u2", oom), "looped");
  assert.equal(crashes.died("ws", "u2", oom), "looped");
  assert.match(crashes.loopMessage("ws"), /^The sandbox crashed again \(OOMKilled in main \(limit 6Gi\)\) 4 min after it was restarted/);
  assert.equal(crashes.replaced("ws"), undefined, "a kept pod has no replacement");
  assert.equal(crashes.last("ws").replaced, false);
  // The guard outlives the retention: only a stop (or the pod idling out) ends it.
  const later = clock;
  clock += 2 * 3_600_000;
  crashes.prune();
  assert.match(crashes.loopMessage("ws"), /crashed again/);
  assert.match(crashes.loopMessage("ws", "u2"), /crashed again/);
  assert.equal(crashes.loopMessage("ws", "u9"), undefined, "a later pod is not the kept one");
  clock = later;
  // Stopping the sandbox clears the guard.
  crashes.clear("ws");
  assert.equal(crashes.loopMessage("ws"), undefined);
  assert.equal(crashes.died("ws", "u3", oom), "replace");
  // A replacement that dies after the window is replaced again.
  clock += 60_000;
  crashes.replaced("ws");
  clock += 11 * 60_000;
  assert.equal(crashes.died("ws", "u4", oom), "replace");
  // Failures are reported for 30 minutes, then forgotten.
  clock += 31 * 60_000;
  assert.equal(crashes.last("ws"), undefined);
  crashes.prune();
  assert.equal(crashes.replaced("ws"), undefined);
});

test("a pod replaced because its profile changed is reported like a crash but never starts a crash loop", () => {
  let clock = 0;
  const crashes = createCrashTracker({ now: () => clock });
  crashes.replacing("ws", "p1", { reason: "ProfileChanged" });
  assert.deepEqual(crashes.replaced("ws"), { reason: "ProfileChanged" });
  // The replacement dies a minute later: an ordinary first crash, replaced.
  clock += 60_000;
  assert.equal(crashes.died("ws", "p2", { reason: "OOMKilled", container: "main" }), "replace");
});


test("checking a rolling finalizer cannot make the same replacement notification repeat", () => {
  const crashes = createCrashTracker();
  const failure = { reason: "SandboxUpdated" };
  crashes.replacing("ws", "old-uid", failure);
  crashes.told("ws");
  crashes.replacing("ws", "old-uid", failure);
  assert.equal(crashes.replaced("ws"), undefined);
  assert.equal(crashes.last("ws").podUid, "old-uid");
});
