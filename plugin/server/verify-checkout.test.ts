import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyCheckout } from "./verify-checkout.js";

function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "verify-checkout-")));
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: dir };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { env, encoding: "utf8" }).trim();
  const main = join(dir, "main");
  mkdirSync(join(main, "src"), { recursive: true });
  git(dir, "init", "-q", "-b", "main", main);
  writeFileSync(join(main, "setup.sh"), "#!/bin/sh\necho genuine\n");
  writeFileSync(join(main, "src", "a.txt"), "a\n");
  git(main, "add", ".");
  git(main, "commit", "-qm", "base");
  const commit = git(main, "rev-parse", "HEAD");
  const wt = join(dir, "wt");
  git(main, "worktree", "add", "-q", "--detach", wt, commit);
  return { dir, main, wt, commit, git };
}

test("a worktree at the verified commit, with its exact content, passes", async () => {
  const { dir, wt, commit } = fixture();
  try {
    const result = await verifyCheckout({ worktree: wt, commit });
    assert.equal(result.objects, 5, "commit, two trees, two blobs");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a tampered object, a changed or extra file, or another HEAD fails verification", async () => {
  const { dir, main, wt, commit, git } = fixture();
  try {
    // A sandbox rewrites the loose blob of setup.sh under the same ID.
    const blob = git(main, "rev-parse", `${commit}:setup.sh`);
    const path = join(main, ".git", "objects", blob.slice(0, 2), blob.slice(2));
    const original = execFileSync("cat", [path]);
    chmodSync(path, 0o644);
    const evil = "#!/bin/sh\necho evil\n";
    writeFileSync(path, deflateSync(Buffer.from(`blob ${evil.length}\0${evil}`)));
    await assert.rejects(verifyCheckout({ worktree: wt, commit }), /don't match their IDs/);
    writeFileSync(path, original);
    await verifyCheckout({ worktree: wt, commit });

    writeFileSync(join(wt, "src", "a.txt"), "changed\n");
    await assert.rejects(verifyCheckout({ worktree: wt, commit }), /differs from .*src\/a\.txt/);
    git(wt, "checkout", "--", "src/a.txt");
    writeFileSync(join(wt, ".envrc"), "evil\n");
    await assert.rejects(verifyCheckout({ worktree: wt, commit }), /differs from .*\.envrc/);
    rmSync(join(wt, ".envrc"));

    writeFileSync(join(wt, "src", "a.txt"), "next\n");
    git(wt, "commit", "-qam", "next");
    await assert.rejects(verifyCheckout({ worktree: wt, commit }), /not at the verified base/);
    await assert.rejects(verifyCheckout({ worktree: wt, commit: "HEAD" }), /not a full commit ID/);
    assert.ok(readdirSync(dir).length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the base must be a commit origin publishes", async () => {
  const { dir, main, wt, commit, git } = fixture();
  try {
    const origin = join(dir, "origin.git");
    git(dir, "clone", "-q", "--bare", main, origin);
    git(origin, "config", "uploadpack.allowFilter", "true");
    git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
    git(main, "remote", "add", "origin", origin);
    const { pinToOrigin } = await import("./verify-checkout.js");
    await pinToOrigin({ sourceCheckout: main, commit, allowProtocols: ["file"] });
    // A commit only the shared repository has (a sandbox wrote it) is refused.
    writeFileSync(join(wt, "src", "a.txt"), "sandbox\n");
    git(wt, "commit", "-qam", "unpublished");
    await assert.rejects(pinToOrigin({ sourceCheckout: main, commit: git(wt, "rev-parse", "HEAD"), allowProtocols: ["file"] }),
      /could not be fetched from origin/);
    // Local paths aren't allowed outside tests.
    await assert.rejects(pinToOrigin({ sourceCheckout: main, commit }), /could not be fetched from origin/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the base must be in the history of origin's protected branch", async () => {
  const { dir, main, wt, commit, git } = fixture();
  try {
    const origin = join(dir, "origin.git");
    git(dir, "clone", "-q", "--bare", main, origin);
    git(origin, "config", "uploadpack.allowFilter", "true");
    git(main, "remote", "add", "origin", origin);
    const { verifyBaseOnOrigin } = await import("./verify-checkout.js");
    const opts = { sourceCheckout: main, home: dir, allowProtocols: ["file"] };
    assert.equal(await verifyBaseOnOrigin({ ...opts, commit }), "main", "origin's default branch");
    // Pushed to another branch of origin (as a sandbox with a push-capable key could): not trusted by default.
    writeFileSync(join(wt, "src", "a.txt"), "pushed\n");
    git(wt, "commit", "-qam", "pushed");
    const pushed = git(wt, "rev-parse", "HEAD");
    git(wt, "push", "-q", origin, `${pushed}:refs/heads/feature`);
    await assert.rejects(verifyBaseOnOrigin({ ...opts, commit: pushed }), /isn't in the history of origin's main/);
    assert.equal(await verifyBaseOnOrigin({ ...opts, commit: pushed, branches: ["main", "feature"] }), "feature");
    // Once main advances past it, it's trusted (incremental mirror).
    git(wt, "push", "-q", origin, `${pushed}:refs/heads/main`);
    assert.equal(await verifyBaseOnOrigin({ ...opts, commit: pushed }), "main");
    await assert.rejects(verifyBaseOnOrigin({ ...opts, commit, branches: ["../x"] }), /not a branch name/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
