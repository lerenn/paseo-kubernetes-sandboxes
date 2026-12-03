import assert from "node:assert/strict";
import { test } from "node:test";
import { createLeaseLeadership } from "./lease.mjs";

function fixture() {
  let time = 1_800_000_000_000;
  let lease;
  let version = 0;
  const kube = {
    async getLease() { return lease && structuredClone(lease); },
    async createLease(value) {
      assert.match(value.spec.renewTime, /\.\d{6}Z$/);
      assert.match(value.spec.acquireTime, /\.\d{6}Z$/);
      if (lease) throw Object.assign(new Error("conflict"), { status: 409 });
      lease = { ...structuredClone(value), metadata: { ...value.metadata, resourceVersion: String(++version) } };
      return structuredClone(lease);
    },
    async replaceLease(_name, value) {
      assert.match(value.spec.renewTime, /\.\d{6}Z$/);
      if (!lease || value.metadata.resourceVersion !== lease.metadata.resourceVersion) {
        throw Object.assign(new Error("conflict"), { status: 409 });
      }
      lease = { ...structuredClone(value), metadata: { ...value.metadata, resourceVersion: String(++version) } };
      return structuredClone(lease);
    },
  };
  return { kube, now: () => time, advance: (ms) => { time += ms; } };
}

test("only one contender acquires an unexpired lease", async () => {
  const f = fixture();
  const a = createLeaseLeadership({ ...f, name: "sandbox-controller", identity: "a" });
  const b = createLeaseLeadership({ ...f, name: "sandbox-controller", identity: "b" });
  assert.deepEqual(await a.contend(), { held: true, epoch: 1 });
  assert.deepEqual(await b.contend(), { held: false, epoch: 0 });
  assert.equal(await a.assertCurrent(), true);
});

test("expired leadership is taken with a higher epoch and fences the former holder", async () => {
  const f = fixture();
  const a = createLeaseLeadership({ ...f, name: "sandbox-controller", identity: "a", durationMs: 3_000 });
  const b = createLeaseLeadership({ ...f, name: "sandbox-controller", identity: "b", durationMs: 3_000 });
  await a.contend();
  f.advance(3_001);
  assert.deepEqual(await b.contend(), { held: true, epoch: 2 });
  assert.equal(await a.assertCurrent(), false);
  assert.deepEqual(await a.contend({ acquire: false }), { held: false, epoch: 1 });
});

test("optimistic update conflict leaves the contender unheld", async () => {
  const f = fixture();
  const leader = createLeaseLeadership({ ...f, name: "lease", identity: "leader" });
  await leader.contend();
  const stale = createLeaseLeadership({ ...f, name: "lease", identity: "stale" });
  assert.equal((await stale.contend()).held, false);
  assert.equal(await stale.assertCurrent(), false);
});

test("release clears only the current holder so a standby can take over", async () => {
  const f = fixture();
  const a = createLeaseLeadership({ ...f, name: "sandbox-controller", identity: "a" });
  const b = createLeaseLeadership({ ...f, name: "sandbox-controller", identity: "b" });
  await a.contend();
  assert.equal(await a.release(), true);
  assert.equal((await a.state()).held, false);
  assert.deepEqual(await b.contend(), { held: true, epoch: 2 });
});

test("former holder cannot release the successor's lease", async () => {
  const f = fixture();
  const a = createLeaseLeadership({ ...f, name: "sandbox-controller", identity: "a", durationMs: 3_000 });
  const b = createLeaseLeadership({ ...f, name: "sandbox-controller", identity: "b", durationMs: 3_000 });
  await a.contend();
  f.advance(3_001);
  await b.contend();
  assert.equal(await a.release(), false);
  assert.equal(await b.assertCurrent(), true);
});

test("an expired Lease cannot be taken from a still-running holder unless takeover is authorized", async () => {
  const f = fixture();
  const a = createLeaseLeadership({ ...f, name: "sandbox-controller", identity: "a", durationMs: 3_000 });
  const b = createLeaseLeadership({ ...f, name: "sandbox-controller", identity: "b", durationMs: 3_000,
    canTakeoverExpired: async (holder) => holder !== "a" });
  await a.contend();
  f.advance(3_001);
  assert.deepEqual(await b.contend(), { held: false, epoch: 0 });
  assert.deepEqual(await a.contend(), { held: true, epoch: 1 });
});
