import assert from "node:assert/strict";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createStaleReplacementQueue, staleHandoffComplete } from "./rolling-replacement.mjs";
import { sessionMappings, sessionStorage } from "./session-storage.mjs";

const workspace = (char) => `sbx-${char.repeat(32)}`;
const assignment = (char) => ({ workspace: workspace(char), podName: workspace(char), podUid: `uid-${char}` });
const object = ({ podName, podUid }) => ({ metadata: { name: podName, uid: podUid } });
const mappings = sessionMappings({ harnesses: { claude: { configDir: "/home/paseo/.claude" } } });

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "sandbox-rolling-replacement-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await chmod(root, 0o2700);
  return () => sessionStorage(root, { uid: process.getuid(), gid: process.getgid() });
}

test("a handoff blocks concurrent launches until UID retirement and durable session unbinding", async (t) => {
  const storageForController = await fixture(t);
  let storage = await storageForController();
  const a = { ...assignment("a"), podName: workspace("c") }; // A claimed warm pod.
  const b = assignment("b");
  await storage.prepareSlot(a.podName);
  await storage.activate(a.podName, a.workspace, mappings);
  let queue = createStaleReplacementQueue(storage.rollingHandoff);
  queue.enqueue(a);
  queue.enqueue(b);

  const replaceB = () => assert.fail("the queue started two workspace handoffs in parallel");
  let markStarted;
  let acknowledgeDelete;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const deleted = new Promise((resolve) => { acknowledgeDelete = resolve; });
  const start = queue.run(a.workspace, async (item, handoff) => {
    assert.deepEqual(item, a);
    assert.equal(handoff.started, false);
    await handoff.begin();
    markStarted();
    await deleted;
    return { pending: true };
  });
  await started;
  assert.deepEqual(await queue.run(b.workspace, replaceB), { state: "busy" });
  acknowledgeDelete();
  await start;
  assert.deepEqual(await queue.run(b.workspace, replaceB), { state: "busy" });

  // A new leader reloads the durable handoff and still waits on Kubernetes and storage independently.
  storage = await storageForController();
  queue = createStaleReplacementQueue(storage.rollingHandoff);
  queue.enqueue(b);
  assert.deepEqual(await queue.handoffFor(a.workspace), a);
  assert.deepEqual(await queue.run(b.workspace, replaceB), { state: "busy" });
  let current = null;
  const poll = (item, handoff) => {
    assert.deepEqual(item, a);
    assert.equal(handoff.started, true);
    return staleHandoffComplete(item, current, storage).then((complete) => ({ pending: !complete }));
  };
  assert.deepEqual(await queue.runNext(poll), { state: "processed", result: { pending: true } });
  await storage.retire(a.podName, a.workspace);
  current = object(a);
  assert.deepEqual(await queue.runNext(poll), { state: "processed", result: { pending: true } });
  current = { metadata: { name: a.podName, uid: "other-pod" } };
  assert.deepEqual(await queue.runNext(poll), { state: "processed", result: { pending: false } });
  assert.equal(await queue.handoffFor(a.workspace), undefined);
  assert.deepEqual(await queue.run(b.workspace, ({ podName }) => podName), { state: "processed", result: b.podName });
});

test("an active workspace stays queued without blocking an eligible idle workspace", async (t) => {
  const storageForController = await fixture(t);
  const storage = await storageForController();
  const queue = createStaleReplacementQueue(storage.rollingHandoff);
  const active = assignment("a");
  const idle = assignment("b");
  queue.enqueue(active);
  queue.enqueue(idle);
  let activeExec = true;
  const eligible = ({ workspace }) => workspace !== active.workspace || !activeExec;
  const replace = ({ podName }) => podName;

  assert.deepEqual(await queue.runNext(replace, eligible), { state: "processed", result: idle.podName });
  assert.equal(queue.has(active.workspace), true);
  activeExec = false;
  assert.deepEqual(await queue.runNext(replace, eligible), { state: "processed", result: active.podName });
  assert.equal(queue.has(active.workspace), false);
});

test("a failed API call after recording a handoff keeps the UID reserved for retry", async (t) => {
  const storageForController = await fixture(t);
  const storage = await storageForController();
  const queue = createStaleReplacementQueue(storage.rollingHandoff);
  const item = assignment("a");
  queue.enqueue(item);
  await assert.rejects(queue.runNext(async (_, { begin }) => {
    await begin();
    throw new Error("transient API failure");
  }), /transient API failure/);
  queue.remove(item.workspace); // A later pod list may omit the old UID, but cannot clear the durable fence.
  assert.deepEqual(await queue.handoffFor(item.workspace), item);
  assert.deepEqual(await queue.runNext((next) => next), { state: "processed", result: item });
  assert.deepEqual(await queue.runNext(() => assert.fail("nothing remains queued")), { state: "idle" });
});
