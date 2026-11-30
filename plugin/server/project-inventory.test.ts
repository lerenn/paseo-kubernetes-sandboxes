import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readProjectInventory } from "./project-inventory.js";

const project = (projectRootPath: string, projectKind: "directory" | "git" = "directory") => ({
  projectId: "fixture", projectDisplayName: "Fixture", projectRootPath, projectKind,
});
const daemon = (...projects: ReturnType<typeof project>[]) => ({
  projects: { list: async () => ({ requestId: "fixture", projects }), subscribe: () => () => {} },
});

test("reads registered directories and linked Git metadata from a full project inventory", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "paseo-inventory-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const main = join(base, "main");
  const linked = join(base, "linked");
  const local = join(base, "local");
  await mkdir(main);
  await mkdir(local);
  const git = (...args: string[]) => execFileSync("git", ["-C", main, ...args], { stdio: "ignore" });
  git("init");
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-m", "initial");
  git("worktree", "add", "--detach", linked, "HEAD");
  const inventory = await readProjectInventory(daemon(project(local), project(linked, "git")));
  assert.ok(inventory.every(({ revision }) => /^[a-f0-9]{64}$/.test(revision)));
  assert.deepEqual(inventory.map(({ root, gitDir }) => ({ root, ...(gitDir && { gitDir }) })), [
    { root: linked, gitDir: join(main, ".git") }, { root: local },
  ]);
  assert.deepEqual(await readProjectInventory(daemon(project(local))), [inventory[1]]);
  const alias = join(base, "alias");
  await symlink(local, alias);
  await assert.rejects(readProjectInventory(daemon(project(alias))), /invalid or unavailable checkout path/);
});
