import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { createPreparedWorktreePool } from "./prepared-worktree.js";

async function eventually<T>(check: () => Promise<T | undefined>): Promise<T> {
  for (let attempt = 0; attempt < 160; attempt++) {
    const value = await check();
    if (value !== undefined) return value;
    await delay(25);
  }
  assert.fail("Timed out waiting for the prepared checkout");
}

test("prepare is keyed by project and base and adopts a native checkout once", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "prepared-checkout-"));
  const repo = join(root, "repo");
  const poolPath = join(root, "pool");
  const pool = createPreparedWorktreePool(poolPath);
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" }).toString().trim();
  try {
    await mkdir(repo);
    git("init", "-q");
    await writeFile(join(repo, "file"), "first");
    git("add", "file");
    const commit = () => git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "base");
    commit();
    git("branch", "first");
    await writeFile(join(repo, "file"), "second");
    git("add", "file");
    commit();
    git("branch", "second");
    const request = {
      kind: "branch-off" as const, repoRoot: repo, sourceCheckout: repo, untrusted: false,
      slug: "native", branch: "native", path: join(root, "native"), baseRef: "refs/heads/first",
    };
    pool.prepare("project", repo, request.baseRef);
    pool.prepare("project", repo, request.baseRef);
    pool.prepare("project", repo, "refs/heads/second");
    assert.equal(await pool.claim({ ...request, untrusted: true }), undefined);
    const claimed = await eventually(() => pool.claim(request));
    assert.deepEqual(claimed, { type: "created", path: request.path });
    assert.equal(git("-C", request.path, "symbolic-ref", "--short", "HEAD"), "native");
    assert.equal(git("-C", request.path, "rev-parse", "HEAD"), git("rev-parse", "first"));
    assert.equal(await pool.claim(request), undefined);

    const other = { ...request, branch: "other", path: join(root, "other"), baseRef: "refs/heads/second" };
    assert.deepEqual(await eventually(() => pool.claim(other)), { type: "created", path: other.path });
    assert.equal(git("-C", other.path, "rev-parse", "HEAD"), git("rev-parse", "second"));
    assert.deepEqual(await readdir(poolPath), []);
  } finally {
    pool.stop();
    await rm(root, { force: true, recursive: true });
  }
});

test("abandoned cleanup preserves dirty checkouts and removes clean detached entries", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "prepared-expired-"));
  const repo = join(root, "repo");
  const poolPath = join(root, "pool");
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" }).toString().trim();
  await mkdir(repo);
  await mkdir(poolPath);
  git("init", "-q");
  git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-qm", "base");
  const clean = join(poolPath, "00000000-0000-0000-0000-000000000001");
  const dirty = join(poolPath, "00000000-0000-0000-0000-000000000002");
  for (const path of [clean, dirty]) {
    git("worktree", "add", "--detach", path);
    await writeFile(path + ".json", JSON.stringify({ repo, commit: git("rev-parse", "HEAD"), expires: 0 }));
  }
  await writeFile(join(dirty, "save-this"), "user data");
  const pool = createPreparedWorktreePool(poolPath);
  try {
    await eventually(async () => await lstat(clean + ".json").catch(() => undefined) ? undefined : true);
    assert.ok((await lstat(join(dirty, "save-this"))).isFile());
    assert.match(git("worktree", "list"), /00000000-0000-0000-0000-000000000002/);
  } finally {
    pool.stop();
    await rm(root, { force: true, recursive: true });
  }
});
