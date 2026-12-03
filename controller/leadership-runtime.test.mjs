import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { createLeadershipRuntime } from "./leadership-runtime.mjs";

function fixture(t) {
  let time = 1_800_000_000_000;
  let version = 0;
  const leases = new Map();
  const pods = new Map();
  const sets = new Map();
  const conflict = () => Object.assign(new Error("conflict"), { status: 409 });
  const kube = {
    async getLease(name) { return structuredClone(leases.get(name) ?? null); },
    async createLease(value) {
      if (leases.has(value.metadata.name)) throw conflict();
      const result = structuredClone(value);
      result.metadata = { ...result.metadata, uid: `uid-${++version}`, resourceVersion: String(version) };
      leases.set(result.metadata.name, result);
      return structuredClone(result);
    },
    async replaceLease(name, value) {
      const current = leases.get(name);
      if (!current || current.metadata.resourceVersion !== value.metadata.resourceVersion) throw conflict();
      const result = structuredClone(value);
      result.metadata = { ...result.metadata, uid: current.metadata.uid, resourceVersion: String(++version) };
      leases.set(name, result);
      return structuredClone(result);
    },
    async deleteLease(name) { leases.delete(name); },
    async *listLeases(selector) {
      const [key, value] = selector.split("=");
      for (const lease of leases.values()) if (lease.metadata.labels?.[key] === value) yield structuredClone(lease);
    },
    async getPod(name) { return structuredClone(pods.get(name)); },
    async getReplicaSet(name) { return structuredClone(sets.get(name)); },
  };
  const make = (name, revision, options) => {
    const replica = `replica-${revision}`;
    pods.set(name, {
      metadata: { name, uid: name, ownerReferences: [{ kind: "ReplicaSet", name: replica, uid: replica, controller: true }] },
      status: { phase: "Running", containerStatuses: [{ restartCount: 0, state: { running: {} } }] },
    });
    sets.set(replica, { metadata: { uid: replica, annotations: { "deployment.kubernetes.io/revision": String(revision) },
      ownerReferences: [{ kind: "Deployment", uid: "deployment", controller: true }] } });
    const runtime = createLeadershipRuntime({ kube, leaseName: "controller", identity: name,
      podName: name, enableDrainRecords: true, now: () => time, tickMs: 5, ...options });
    t.after(() => runtime.stop().catch(() => {}));
    return runtime;
  };
  return { make, kube, pods, leases, advance: (delta) => { time += delta; } };
}

async function until(check) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (check()) return;
    await delay(5);
  }
  assert.ok(check(), "timed out waiting for leadership condition");
}

test("running Pod alone does not trigger a handoff, the initialized higher-revision candidate does", async (t) => {
  const f = fixture(t);
  const old = f.make("old", 1);
  const next = f.make("next", 2);
  await old.start();
  await delay(20);
  assert.equal(old.state().accepting, true);

  const releaseMutation = await old.enterMutation();
  const endExec = old.execStarted("workspace-1");
  t.after(endExec);
  await next.start();
  await until(() => !old.state().accepting);
  assert.equal(next.state().accepting, false);
  assert.equal(f.leases.get("controller").spec.holderIdentity, "old");
  assert.equal(await old.enterMutation(), undefined);

  releaseMutation();
  releaseMutation();
  await until(() => next.state().accepting);
  assert.equal(next.workspaceDraining("workspace-1"), true);
  assert.equal(old.state().accepting, false);
  assert.equal(await old.enterMutation(), undefined);
  f.advance(60_000);
  await until(() => next.state().accepting);
  assert.equal(next.workspaceDraining("workspace-1"), true, "time alone must not release a live Pod's record");
  endExec();
  await until(() => !next.workspaceDraining("workspace-1"));
  await Promise.all([old.stop(), next.stop()]);
});

test("a still-present holder remains fenced against takeover after expiry, even while terminating", async (t) => {
  const f = fixture(t);
  const stuck = f.make("stuck", 1);
  const other = f.make("other", 1);
  await stuck.start();
  const replaceLease = f.kube.replaceLease;
  f.kube.replaceLease = async (name, value) => {
    if (value.spec.holderIdentity === "stuck") throw Object.assign(new Error("blocked renewal"), { status: 409 });
    return replaceLease(name, value);
  };
  f.advance(60_000);
  f.pods.get("stuck").metadata.deletionTimestamp = "2026-01-01T00:00:00Z";
  await other.start();
  assert.equal(other.state().accepting, false);
  assert.equal(await stuck.enterMutation(), undefined);
  assert.equal(f.leases.get("controller").spec.holderIdentity, "stuck");
  f.pods.get("stuck").status.phase = "Failed";
  await delay(20);
  assert.equal(other.state().accepting, false, "a Pod phase does not prove a disconnected process stopped");
  f.pods.delete("stuck");
  await until(() => other.state().accepting);
  await Promise.all([stuck.stop(), other.stop()]);
});

test("a failed drain publication refuses successor readiness and is retried after the Lease recovers", async (t) => {
  const f = fixture(t);
  const old = f.make("old", 1);
  const next = f.make("next", 2);
  await old.start();
  const endExec = old.execStarted("workspace");
  t.after(endExec);
  const createLease = f.kube.createLease;
  let fail = true;
  f.kube.createLease = async (value) => {
    if (fail && value.metadata.name === "paseo-drain-old") throw new Error("drain unavailable");
    return createLease(value);
  };
  await next.start();
  await until(() => !old.state().accepting);
  assert.equal(next.state().accepting, false);
  assert.equal(f.leases.get("controller").spec.holderIdentity, "old");
  fail = false;
  await until(() => next.state().accepting);
  assert.equal(next.workspaceDraining("workspace"), true);
  endExec();
  await Promise.all([old.stop(), next.stop()]);
});

test("a candidate that restarts while the old request runs must announce again before it can take over", async (t) => {
  const f = fixture(t);
  const old = f.make("old", 1);
  const next = f.make("next", 2);
  await old.start();
  const release = await old.enterMutation();
  await next.start();
  await until(() => !old.state().accepting);
  f.pods.get("next").status.containerStatuses[0].restartCount += 1;
  release();
  await until(() => old.state().accepting);
  assert.equal(next.state().accepting, false);
  assert.equal(f.leases.get("controller").spec.holderIdentity, "old");
  f.advance(16_000);
  await until(() => next.state().accepting);
  await Promise.all([old.stop(), next.stop()]);
});


test("Downward API identity must match the Pod in the Kubernetes API before acquisition", async (t) => {
  const f = fixture(t);
  const candidate = f.make("guest", 1, { identity: "host-uid" });
  await candidate.start();
  assert.equal(candidate.state().accepting, false);
  assert.equal(f.leases.has("controller"), false);
  await candidate.stop();
});
