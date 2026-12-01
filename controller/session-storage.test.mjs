import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fork } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { directorySyncMode, sessionCommand, sessionMappings, sessionStorage, sessionWriterStopped, storageMount } from "./session-storage.mjs";

const mappings = sessionMappings({ harnesses: { claude: { configDir: "/home/paseo/.claude" },
  codex: { configDir: "/home/paseo/.codex" } } });
const id = (character) => "sbx-" + character.repeat(32);

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "sandbox-transcripts-"));
  await chmod(root, 0o2700);
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("warm and cold slots move workspace state and survive controller reconstruction", async (t) => {
  const root = await fixture(t);
  const permissions = { uid: process.getuid(), gid: process.getgid() };
  const oldSlot = id("a");
  const newSlot = id("b");
  const isolatedSlot = id("c");
  const workspace = id("d");
  const otherWorkspace = id("e");
  const storage = await sessionStorage(root, permissions);
  await Promise.all([oldSlot, newSlot, isolatedSlot].map(storage.prepareSlot));
  await assert.rejects(storage.activate(id("f"), workspace, mappings), /no slot/);
  await Promise.all([storage.activate(oldSlot, workspace, mappings), storage.activate(isolatedSlot, otherWorkspace, mappings)]);
  const session = "session.jsonl";
  await writeFile(join(root, "slots", oldSlot, workspace, "claude", "projects", session), "original session\n");
  assert.deepEqual(await readdir(join(root, "slots", isolatedSlot)), [otherWorkspace]);
  assert.deepEqual((await readdir(join(root, "slots", isolatedSlot, otherWorkspace, "codex"))).sort(),
    ["archived_sessions", "sessions"]);

  const restarted = await sessionStorage(root, permissions);
  await restarted.activate(oldSlot, workspace, mappings);
  await assert.rejects(restarted.activate(newSlot, workspace, mappings), /still bound/);
  await restarted.retire(oldSlot, workspace);
  await restarted.retire(oldSlot, workspace);
  await restarted.activate(newSlot, workspace, mappings);
  assert.equal(await readFile(join(root, "slots", newSlot, workspace, "claude", "projects", session), "utf8"), "original session\n");
  assert.deepEqual(await readdir(join(root, "slots", isolatedSlot)), [otherWorkspace]);
  await restarted.retire(newSlot, workspace);
  assert.equal(await readFile(join(root, "workspaces", workspace, "claude", "projects", session), "utf8"), "original session\n");

  // A cold pod is named after its workspace and binds after it is created.
  await restarted.prepareSlot(workspace);
  restarted.created(workspace);
  await restarted.activate(workspace, workspace, mappings);
  assert.equal(await readFile(join(root, "slots", workspace, workspace, "claude", "projects", session), "utf8"), "original session\n");
  await restarted.retire(workspace, workspace);
  assert.deepEqual((await readdir(join(root, "slots"))).sort(), [isolatedSlot].sort());
});

test("missing bound pods remain fenced while empty orphan slots can be reclaimed", async (t) => {
  const root = await fixture(t);
  const storage = await sessionStorage(root, { uid: process.getuid(), gid: process.getgid() });
  const [bound, empty, pending, live] = ["a", "b", "c", "d"].map(id);
  for (const name of [bound, empty, live]) { await storage.prepareSlot(name); storage.created(name); }
  await storage.activate(bound, id("e"), mappings);
  await storage.prepareSlot(pending);
  assert.deepEqual(await storage.unboundOrphans(new Set([live])), [empty]);
  await assert.rejects(storage.requireUnbound(id("e")), /still bound/);
  await storage.retire(empty);
  assert.deepEqual(await readdir(join(root, "workspaces")), []);
  assert.deepEqual((await readdir(join(root, "slots"))).sort(), [bound, pending, live].sort());
  assert.deepEqual(await readdir(join(root, "bindings")), [id("e")]);
});

test("phase alone cannot fence a previously scheduled transcript writer", () => {
  const terminating = { metadata: { deletionTimestamp: "now" }, spec: { nodeName: "node" } };
  assert.equal(sessionWriterStopped({ ...terminating, status: { phase: "Failed" } }), false);
  assert.equal(sessionWriterStopped({ ...terminating, status: { containerStatuses: [
    { name: "main", state: { running: {} } }, { name: "docker", state: { terminated: {} } },
  ] } }), false);
  assert.equal(sessionWriterStopped({ ...terminating, status: { containerStatuses: [
    { name: "main", containerID: "containerd://test", state: { terminated: { reason: "ContainerStatusUnknown" } } },
  ] } }), false);
  assert.equal(sessionWriterStopped({ ...terminating, status: { containerStatuses: [
    { name: "main", state: { terminated: { containerID: "containerd://test" } } },
  ] } }), true);
  assert.equal(sessionWriterStopped({ ...terminating, spec: {} }), true);
  assert.equal(sessionWriterStopped({ ...terminating, metadata: {} }), false);
});

test("the launch uses its effective config directory without rewriting settings", async (t) => {
  const home = await fixture(t);
  const configDir = join(home, "custom");
  await mkdir(join(configDir, "projects"), { recursive: true });
  await writeFile(join(configDir, "settings.json"), "fixture");
  const env = { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: configDir };
  const [sh, ...args] = sessionCommand({
    mappings: sessionMappings({ harnesses: { claude: { configDir } } }), workspace: id("a"),
  }, ["true"]);
  assert.match(spawnSync(sh, args, { env: { ...env, CLAUDE_CONFIG_DIR: join(home, "other") }, encoding: "utf8" }).stderr,
    /differs from its session persistence mapping/);
  assert.match(spawnSync(sh, args, { env, encoding: "utf8" }).stderr, /already contains other data/);
  assert.equal(await readFile(join(configDir, "settings.json"), "utf8"), "fixture");
  assert.deepEqual((await readdir(configDir)).sort(), ["projects", "settings.json"]);
});

test("a controller killed mid-move leaves exactly one recoverable copy of the session state", async (t) => {
  const root = await fixture(t);
  const permissions = { uid: process.getuid(), gid: process.getgid() };
  const workspace = id("d");
  const pods = [id("a"), id("b")];
  const storage = await sessionStorage(root, permissions);
  await storage.prepareSlot(pods[0]);
  storage.created(pods[0]);
  await storage.activate(pods[0], workspace, mappings);
  await writeFile(join(root, "slots", pods[0], workspace, "claude", "projects", "session.jsonl"), "original session\n");
  await storage.retire(pods[0], workspace);

  const copies = async () => {
    const found = [];
    for (const parent of [join(root, "workspaces"), ...pods.map((pod) => join(root, "slots", pod))]) {
      const file = join(parent, workspace, "claude", "projects", "session.jsonl");
      try { found.push([parent, await readFile(file, "utf8")]); } catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    return found;
  };
  const states = new Set();
  for (let attempt = 0; attempt < 24; attempt++) {
    const child = fork(new URL("./session-storage-mover.fixture.mjs", import.meta.url), [root, workspace, ...pods],
      { stdio: ["ignore", "ignore", "inherit", "ipc"] });
    await new Promise((resolve, reject) => { child.once("message", resolve); child.once("exit", reject); });
    await delay(1 + (attempt * 7) % 23);
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGKILL");
    await exited;

    // The state is in exactly one place at every instant: rename is atomic.
    const before = await copies();
    assert.equal(before.length, 1, JSON.stringify(before));
    assert.equal(before[0][1], "original session\n");
    const restarted = await sessionStorage(root, permissions);
    const bound = (await readdir(join(root, "bindings"))).includes(workspace)
      ? await readlink(join(root, "bindings", workspace)) : undefined;
    states.add(JSON.stringify([bound ?? null, before[0][0]]));
    if (attempt % 2 && bound) {
      // The pod is still live after a controller restart: binding again completes the move.
      await restarted.activate(bound, workspace, mappings);
      const live = await copies();
      assert.deepEqual(live, [[join(root, "slots", bound), "original session\n"]]);
      await restarted.retire(bound, workspace);
    } else {
      // Both pods are gone and fenced: retirement returns the state to workspaces/.
      for (const pod of pods) await restarted.retire(pod, workspace);
    }
    assert.deepEqual(await copies(), [[join(root, "workspaces"), "original session\n"]]);
    assert.deepEqual(await readdir(join(root, "bindings")), []);
    assert.deepEqual(await readdir(join(root, "slots")), []);
  }
  // The kills landed at different points of the move, not only between moves.
  assert.ok(states.size >= 3, [...states].join(" "));
});

test("directory sync is skipped only for an acknowledged hard NFS mount", () => {
  const mountinfo = [
    "36 35 98:0 / /sessions rw,relatime shared:1 - nfs4 server:/export rw,vers=4.0,hard,proto=tcp",
    "37 35 98:1 / /soft rw,relatime - nfs server:/export rw,vers=3,soft",
    "38 35 98:2 / /local rw,relatime - ext4 /dev/sda1 rw",
  ].join("\n");
  const nfs = storageMount(mountinfo, "/sessions");
  assert.equal(nfs.fsType, "nfs4");
  assert.equal(storageMount(mountinfo, "/sessions/sub"), undefined);
  assert.equal(directorySyncMode(nfs), "fsync");
  assert.equal(directorySyncMode(nfs, { nfsSyncExport: true }), "nfs-sync-export");
  assert.throws(() => directorySyncMode(storageMount(mountinfo, "/soft"), { nfsSyncExport: true }), /hard NFS mount/);
  assert.throws(() => directorySyncMode(storageMount(mountinfo, "/local"), { nfsSyncExport: true }), /applies only to NFS/);
  assert.equal(directorySyncMode(storageMount(mountinfo, "/local")), "fsync");
  assert.throws(() => directorySyncMode(undefined), /Mount the durable session PVC/);
});
