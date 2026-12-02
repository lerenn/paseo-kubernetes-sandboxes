import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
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
    async getPod(name) { return name === current?.metadata.name ? structuredClone(current) : undefined; },
    async removeFinalizer(p, finalizer) { released.push([p.metadata.uid, p.metadata.resourceVersion, finalizer]); current = undefined; },
  };
  const run = (options) => retireFenced({ kube, storage, serviceName: "backend", pod: id("a"), uid: "uid-a", now, ...options });
  await assert.rejects(run({ uid: "other" }), /has UID uid-a, not other/);
  await assert.rejects(run({ serviceName: "other-backend" }), /not a sandbox of this controller/);
  await assert.rejects(run({ now: Date.parse("2026-12-02T09:50:00Z") }), /is not stuck/);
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
