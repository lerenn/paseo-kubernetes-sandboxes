import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sessionCommand, sessionMappings, sessionStorage, sessionWriterStopped } from "./session-storage.mjs";

const mappings = sessionMappings({ harnesses: { claude: { configDir: "/home/paseo/.claude" },
  codex: { configDir: "/home/paseo/.codex" } } });
const id = (character) => "sbx-" + character.repeat(32);

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "sandbox-transcripts-"));
  await chmod(root, 0o2700);
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("standby transcript assignment and retirement survive controller reconstruction", async (t) => {
  const root = await fixture(t);
  const permissions = { uid: process.getuid(), gid: process.getgid() };
  const oldSlot = id("a");
  const newSlot = id("b");
  const isolatedSlot = id("c");
  const workspace = id("d");
  const otherWorkspace = id("e");
  const storage = await sessionStorage(root, permissions);
  await Promise.all([oldSlot, newSlot, isolatedSlot].map(storage.prepareStandby));
  await Promise.all([storage.activate(oldSlot, workspace, mappings), storage.activate(isolatedSlot, otherWorkspace, mappings)]);
  const session = "session.jsonl";
  await writeFile(join(root, "slots", oldSlot, workspace, "claude", "projects", session), "original session\n");
  assert.deepEqual(await readdir(join(root, "slots", isolatedSlot)), [otherWorkspace]);
  assert.deepEqual((await readdir(join(root, "slots", isolatedSlot, otherWorkspace, "codex"))).sort(),
    ["archived_sessions", "sessions"]);

  const restarted = await sessionStorage(root, permissions);
  await restarted.activate(oldSlot, workspace, mappings);
  await assert.rejects(restarted.activate(newSlot, workspace, mappings), /still bound/);
  await assert.rejects(restarted.prepareCold(workspace, mappings), /still bound/);
  await restarted.retire(oldSlot, workspace);
  await restarted.retire(oldSlot, workspace);
  await restarted.activate(newSlot, workspace, mappings);
  assert.equal(await readFile(join(root, "slots", newSlot, workspace, "claude", "projects", session), "utf8"), "original session\n");
  assert.deepEqual(await readdir(join(root, "slots", isolatedSlot)), [otherWorkspace]);

  await restarted.retire(newSlot, workspace);
  await restarted.prepareCold(workspace, mappings);
  assert.equal(await readFile(join(root, "workspaces", workspace, "claude", "projects", session), "utf8"), "original session\n");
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
    mappings: sessionMappings({ harnesses: { claude: { configDir } } }),
  }, ["true"]);
  assert.match(spawnSync(sh, args, { env: { ...env, CLAUDE_CONFIG_DIR: join(home, "other") }, encoding: "utf8" }).stderr,
    /differs from its session persistence mapping/);
  assert.match(spawnSync(sh, args, { env, encoding: "utf8" }).stderr, /already contains other data/);
  assert.equal(await readFile(join(configDir, "settings.json"), "utf8"), "fixture");
  assert.deepEqual((await readdir(configDir)).sort(), ["projects", "settings.json"]);
});
