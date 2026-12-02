import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  errorTail, markTouched, readSetupState, repositorySlug, runWorktreeSetup, settleInterrupted, setupFor, setupStateFile,
} from "./worktree-setup.js";

function scratch() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "worktree-setup-")));
  const worktree = join(dir, "wt");
  mkdirSync(worktree);
  return { dir, worktree };
}

test("repository slugs match across https, ssh and scp-style origins", () => {
  for (const url of ["https://github.com/anyshift-io/anyshift-monorepo.git", "git@github.com:anyshift-io/anyshift-monorepo.git",
    "ssh://git@GitHub.com/anyshift-io/anyshift-monorepo", "https://github.com/anyshift-io/anyshift-monorepo/"]) {
    assert.equal(repositorySlug(url), "github.com/anyshift-io/anyshift-monorepo");
  }
  assert.equal(repositorySlug("file:///srv/repo"), undefined);
});

test("setup is chosen by the source checkout's origin or path, and profile", async () => {
  const { dir } = scratch();
  const home = process.env.HOME;
  process.env.HOME = dir;
  try {
    const repo = join(dir, "repo");
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-C", repo, "remote", "add", "origin", "git@github.com:anyshift-io/anyshift-monorepo.git"]);
    const entry = { repository: "github.com/anyshift-io/anyshift-monorepo", command: ["true"], timeoutSeconds: 60 };
    assert.equal(await setupFor([entry], { sourceCheckout: repo, profile: "lab/docker" }), entry);
    assert.equal(await setupFor([{ ...entry, profiles: ["lab/standard"] }], { sourceCheckout: repo, profile: "lab/docker" }), undefined);
    assert.equal(await setupFor([{ ...entry, repository: "github.com/other/repo" }], { sourceCheckout: repo, profile: "lab/docker" }), undefined);
    assert.equal((await setupFor([{ ...entry, repository: repo }], { sourceCheckout: repo, profile: "lab/docker" }))?.repository, repo);
    assert.equal(await setupFor([], { sourceCheckout: repo, profile: "lab/docker" }), undefined);
  } finally {
    process.env.HOME = home;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("setup runs once in the worktree with Paseo's paths, and a failure stays failed until a retry", async () => {
  const { dir, worktree } = scratch();
  try {
    const script = join(dir, "setup.sh");
    writeFileSync(script, `#!/bin/sh\necho "$PWD|$PASEO_WORKTREE_PATH|$PASEO_SOURCE_CHECKOUT_PATH" >> "${join(dir, "runs")}"\n` +
      `[ -f "${join(dir, "fail")}" ] && { echo "token=abc123 broke" >&2; exit 3; }\nexit 0\n`);
    const run = (retry = false) => runWorktreeSetup({ workspaceId: "w1", worktree, sourceCheckout: "/src/repo", home: dir, retry,
      entry: { repository: "x", command: ["sh", script], timeoutSeconds: 30 } });
    writeFileSync(join(dir, "fail"), "");
    const failed = await run();
    assert.equal(failed.state, "failed");
    assert.match(failed.message!, /exit 3/);
    assert.match(failed.message!, /token=\*\*\* broke/);
    assert.ok(!failed.message!.includes("abc123"));
    assert.equal((await run()).state, "failed", "not re-run without a retry");
    rmSync(join(dir, "fail"));
    assert.equal((await run(true)).state, "done");
    assert.equal((await run(true)).state, "done", "done stays done");
    assert.deepEqual(readFileSync(join(dir, "runs"), "utf8").trim().split("\n"), [
      `${worktree}|${worktree}|/src/repo`, `${worktree}|${worktree}|/src/repo`,
    ]);
    assert.equal((await readSetupState(setupStateFile("w1", dir)))?.state, "done");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("setup times out, and never runs again once a sandbox touched the worktree", async () => {
  const { dir, worktree } = scratch();
  try {
    const slow = await runWorktreeSetup({ workspaceId: "w2", worktree, sourceCheckout: "/src", home: dir,
      entry: { repository: "x", command: ["sleep", "30"], timeoutSeconds: 1 } });
    assert.equal(slow.state, "failed");
    assert.match(slow.message!, /timed out after 1 s/);
    await markTouched(setupStateFile("w2", dir));
    const again = await runWorktreeSetup({ workspaceId: "w2", worktree, sourceCheckout: "/src", home: dir, retry: true,
      entry: { repository: "x", command: ["true"], timeoutSeconds: 10 } });
    assert.equal(again.state, "failed");
    assert.match(again.message!, /can't run again automatically/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a setup interrupted by a daemon restart fails closed, and error tails mask credentials", async () => {
  const { dir } = scratch();
  try {
    const file = setupStateFile("w3", dir);
    mkdirSync(join(dir, ".paseo-sandbox", "worktree-setup"), { recursive: true });
    writeFileSync(file, JSON.stringify({ state: "pending", startedAt: new Date().toISOString() }));
    await settleInterrupted(file);
    assert.match((await readSetupState(file))!.message!, /interrupted/);
    assert.equal(errorTail("a\nfetch https://user:pw@host/x failed\npassword: hunter2\n"),
      "a\nfetch https://***@host/x failed\npassword: ***");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
