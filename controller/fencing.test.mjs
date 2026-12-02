import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { stuckMessage, stuckTerminatingSeconds } from "./fencing.mjs";
import { label, managedBy } from "./pod.mjs";
import { retireFenced } from "./retire-fenced.mjs";
import { sessionFinalizer, sessionMappings, sessionStorage } from "./session-storage.mjs";

const now = Date.parse("2026-12-02T10:00:00Z");
const id = (c) => "sbx-" + c.repeat(32);
const pod = (overrides = {}) => ({
  metadata: {
    name: id("a"), uid: "uid-a", resourceVersion: "7", finalizers: [sessionFinalizer],
    ownerReferences: [{ apiVersion: "v1", kind: "Service", name: "backend", uid: "service-uid" }],
    deletionTimestamp: "2026-12-02T09:45:00Z",
    labels: { [label.managed]: managedBy, [label.instance]: "backend", [label.pool]: "standard", [label.assignment]: id("b") },
    ...overrides.metadata,
  },
  spec: { nodeName: "node-1", ...overrides.spec },
  status: { containerStatuses: [{ name: "main", state: { running: {} } }], ...overrides.status },
});

test("a sandbox is stuck after 10 minutes Terminating without a confirmed writer stop", () => {
  assert.equal(stuckTerminatingSeconds(pod(), now), 900);
  assert.equal(stuckTerminatingSeconds(pod({ metadata: { deletionTimestamp: "2026-12-02T09:55:00Z" } }), now), undefined);
  assert.equal(stuckTerminatingSeconds(pod({ metadata: { finalizers: [] } }), now), undefined);
  assert.equal(stuckTerminatingSeconds(pod({ metadata: { deletionTimestamp: undefined } }), now), undefined);
  // The controller retires these normally: a confirmed stop, or an unclaimed warm pod.
  assert.equal(stuckTerminatingSeconds(pod({ status: { containerStatuses: [
    { name: "main", state: { terminated: { containerID: "containerd://x", reason: "Completed" } } }] } }), now), undefined);
  assert.equal(stuckTerminatingSeconds(pod({ metadata: { labels: { [label.pool]: "standard" } } }), now), undefined);
  assert.match(stuckMessage(pod(), 900), /Terminating for 15 minutes.*recover-a-sandbox-stuck-in-terminating/);
});

test("retire-fenced releases only the exact stuck pod and moves its session state like a normal stop", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "retire-fenced-"));
  await chmod(root, 0o2700);
  t.after(() => rm(root, { recursive: true, force: true }));
  const storage = await sessionStorage(root, { uid: process.getuid(), gid: process.getgid() });
  const mappings = sessionMappings({ harnesses: { claude: { configDir: "/home/paseo/.claude" } } });
  await storage.prepareSlot(id("a"));
  storage.created(id("a"));
  await storage.activate(id("a"), id("b"), mappings);
  await writeFile(join(root, "slots", id("a"), id("b"), "claude", "projects", "s.jsonl"), "history\n");

  let current = pod();
  const released = [];
  const kube = {
    async getService() { return { metadata: { uid: "service-uid" } }; },
    async getPod(name) { return name === current?.metadata.name ? structuredClone(current) : undefined; },
    async removeFinalizer(p, finalizer) { released.push([p.metadata.uid, p.metadata.resourceVersion, finalizer]); current = undefined; },
  };
  const run = (options) => retireFenced({ kube, storage, serviceName: "backend", pod: id("a"), uid: "uid-a", now, ...options });
  await assert.rejects(run({ uid: "other" }), /has UID uid-a, not other/);
  await assert.rejects(run({ serviceName: "other-backend" }), /not a sandbox of this controller/);
  await assert.rejects(run({ now: Date.parse("2026-12-02T09:50:00Z") }), /is not stuck/);
  current.metadata.ownerReferences = [{ uid: "other-service" }];
  await assert.rejects(run(), /not a sandbox of this controller/);
  current = pod();
  await run({ dryRun: true });
  assert.deepEqual(released, []);
  assert.deepEqual(await readdir(join(root, "slots")), [id("a")]);

  await run();
  assert.equal(await readFile(join(root, "workspaces", id("b"), "claude", "projects", "s.jsonl"), "utf8"), "history\n");
  assert.deepEqual(await readdir(join(root, "slots")), []);
  assert.deepEqual(await readdir(join(root, "bindings")), []);
  assert.deepEqual(released, [["uid-a", "7", sessionFinalizer]]);
  await assert.rejects(run(), /no longer exists/);
});

test("retire-fenced refuses a workspace bound elsewhere or already parked, and re-checks before releasing", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "retire-fenced-"));
  await chmod(root, 0o2700);
  t.after(() => rm(root, { recursive: true, force: true }));
  const storage = await sessionStorage(root, { uid: process.getuid(), gid: process.getgid() });
  const mappings = sessionMappings({ harnesses: { claude: { configDir: "/home/paseo/.claude" } } });
  let current = pod();
  const released = [];
  const kube = {
    async getService() { return { metadata: { uid: "service-uid" } }; },
    async getPod() { return current && structuredClone(current); },
    async removeFinalizer(p) { released.push(p.metadata.resourceVersion); },
  };
  const run = () => retireFenced({ kube, storage, serviceName: "backend", pod: id("a"), uid: "uid-a", now });
  // The workspace is bound to a newer pod: this stale pod must not move its state.
  await storage.prepareSlot(id("c"));
  storage.created(id("c"));
  await storage.activate(id("c"), id("b"), mappings);
  await assert.rejects(run(), /bound to pod sbx-c+, not sbx-a+/);
  await storage.retire(id("c"), id("b"));
  // An existing workspaces/<workspace> is never overwritten, and nothing is released.
  await storage.prepareSlot(id("a"));
  storage.created(id("a"));
  await mkdir(join(root, "slots", id("a"), id("b")), { recursive: true });
  await assert.rejects(run(), /already has a destination/);
  assert.deepEqual(released, []);
  await rm(join(root, "slots", id("a"), id("b")), { recursive: true });
  // The pod changed after the storage step: the release is refused.
  let reads = 0;
  kube.getPod = async () => (++reads === 1 ? structuredClone(current) : { ...structuredClone(current),
    metadata: { ...current.metadata, finalizers: [] } });
  await assert.rejects(run(), /no longer holds the session-writer finalizer/);
  assert.deepEqual(released, []);
});
