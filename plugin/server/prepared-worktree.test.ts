import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { createPreparedWorktreePool } from "./prepared-worktree.js";

test("a prepared checkout is claimed once and retries reuse it", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "prepared-worktree-"));
  const repo = join(root, "repo");
  const worktreeRoot = join(root, "worktrees");
  const configPath = join(root, "config.json");
  const pool = createPreparedWorktreePool(configPath);
  try {
    await mkdir(repo);
    await mkdir(worktreeRoot);
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
    git("init", "-q");
    await writeFile(join(repo, "file"), "ready");
    git("add", "file");
    git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "initial");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    const request = { projectId: "project", cwd: repo, connectionId: "gateway", profile: "standard", baseBranch: "origin/main" };
    const script = join(repo, "setup.sh");
    await writeFile(script, 'test "$PWD" = "$PASEO_WORKTREE_PATH" && printf done > .setup-ready\n');
    await writeFile(configPath, JSON.stringify({
      ...request, repo, worktreeRoot, setup: { script, verifyFile: ".setup-ready" },
    }));
    pool.start();
    let results: (string | undefined)[] = [];
    for (let attempt = 0; attempt < 100; attempt++) {
      results = await Promise.all(["first", "second"].map((key) => pool.claim({ ...request, key })));
      if (results.some(Boolean)) break;
      await delay(25);
    }
    assert.equal(results.filter(Boolean).length, 1);
    const selected = results[0] ?? results[1]!;
    assert.equal(await readFile(join(selected, "file"), "utf8"), "ready");
    assert.equal(await readFile(join(selected, ".setup-ready"), "utf8"), "done");
    assert.equal(await pool.claim({ ...request, key: results[0] ? "first" : "second" }), selected);
    assert.equal(await pool.claim({ ...request, key: "other", profile: "docker" }), undefined);
  } finally {
    pool.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("failed and retired unused checkouts are cleaned without discarding files or claims", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "prepared-cleanup-"));
  const repo = join(root, "repo");
  const worktreeRoot = join(root, "worktrees");
  const configPath = join(root, "config.json");
  const pool = createPreparedWorktreePool(configPath);
  const waitFor = async (condition: () => Promise<boolean>) => {
    for (let attempt = 0; attempt < 300; attempt++) {
      if (await condition()) return;
      await delay(25);
    }
    assert.fail("Timed out waiting for pool refresh");
  };
  try {
    await mkdir(repo);
    await mkdir(worktreeRoot);
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" }).toString();
    const commit = () => {
      git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-qm", "base");
      git("update-ref", "refs/remotes/origin/main", "HEAD");
    };
    git("init", "-q");
    commit();
    const sourceHead = git("rev-parse", "HEAD").trim();
    commit();
    git("reset", "--hard", sourceHead);
    const request = { projectId: "project", connectionId: "gateway", profile: "standard", baseBranch: "origin/main" };
    const script = join(repo, "setup.sh");
    await writeFile(script, 'printf started > "$PASEO_SOURCE_CHECKOUT_PATH/attempt"; exit 1\n');
    await writeFile(configPath, JSON.stringify({ ...request, repo, worktreeRoot, setup: { script } }));
    const branches = () => git("branch", "--format=%(refname:short)", "--list", "paseo-prepared-*").trim().split(/\s+/).filter(Boolean);
    pool.start();
    await waitFor(async () => await readFile(join(repo, "attempt"), "utf8").catch(() => "") === "started" &&
      branches().length === 0);
    assert.equal(await pool.claim({ ...request, key: "key" }), undefined);
    await writeFile(script, "exit 0\n");
    await waitFor(async () => branches().length === 1);
    const [retired] = branches();
    await delay(100);
    git("merge", "--ff-only", "origin/main");
    commit();
    await waitFor(async () => branches().length === 1 && !branches().includes(retired));
    let claimed: string | undefined;
    await waitFor(async () => {
      claimed = await pool.claim({ ...request, key: "key" });
      return claimed !== undefined;
    });
    await writeFile(join(claimed!, "user-data"), "keep");
    commit();
    assert.equal(await pool.claim({ ...request, key: "key" }), claimed);
    assert.equal(await readFile(join(claimed!, "user-data"), "utf8"), "keep");
    await writeFile(script, 'printf retained > partial-output; exit 1\n');
    let failedPath: string | undefined;
    await waitFor(async () => {
      for (const branch of branches()) {
        const path = join(worktreeRoot, branch);
        if (await readFile(join(path, "partial-output"), "utf8").catch(() => "") === "retained") {
          failedPath = path;
          return true;
        }
      }
      return false;
    });
    const retained = branches();
    await delay(5_300);
    assert.deepEqual(branches(), retained);
    assert.equal(await readFile(join(failedPath!, "partial-output"), "utf8"), "retained");
    assert.equal(await pool.claim({ ...request, key: "key" }), claimed);
    await rm(configPath);
    assert.equal(await pool.claim({ ...request, key: "key" }), undefined);
  } finally {
    pool.stop();
    await rm(root, { recursive: true, force: true });
  }
});
