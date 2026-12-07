import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createReservationStore } from "./prepared-worktree.js";
import { warmSubmodulePolicy } from "./warm-checkout.js";

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=Test",
  "-c", "user.email=test@example.test", ...args], { stdio: "pipe" }).toString().trim();

test("Git initializes an unrelated project's nested modules and fails cold on unsafe or mismatched plans", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "warm-audio-"));
  const previous = process.env.GIT_SSH_COMMAND;
  const pool = { connectionId: "test", profile: "standard" };
  const host = "git@audio.example.test";
  async function repository(name: string) {
    const path = join(root, name);
    await mkdir(path);
    git(path, "init", "-qb", "main");
    git(path, "remote", "add", "origin", `${host}:audio/${name}`);
    await writeFile(join(path, "README"), name);
    git(path, "add", "README");
    git(path, "commit", "-qm", "initial");
    return path;
  }
  async function addLink(repo: string, module: string, path: string, commit: string, url: string) {
    await writeFile(join(repo, ".gitmodules"), `[submodule "${module}"]\npath = ${path}\nurl = ${url}\n`);
    git(repo, "add", ".gitmodules");
    git(repo, "update-index", "--add", "--cacheinfo", `160000,${commit},${path}`);
    git(repo, "commit", "-qm", "gitlink");
  }
  const store = createReservationStore(join(root, "worktrees"), {
    warmSetup: (r) => warmSubmodulePolicy(undefined, r),
    // Serve origin through the actual verifier using the private SSH transport fixture.
    verifyOrigin: async (args) => {
      const { verifyBaseOnOrigin } = await import("./verify-checkout.js");
      return verifyBaseOnOrigin({ ...args, home: root });
    },
  });
  try {
    const leaf = await repository("samples");
    const child = await repository("codecs");
    const repo = await repository("recorder");
    const empty = await store.prepare("audio", repo, "main", pool);
    assert.ok(empty);
    assert.equal(empty.submodules, undefined);

    const ssh = join(root, "ssh");
    await writeFile(ssh, `#!/bin/sh
for arg do last=$arg; done
case "$last" in
  "git-upload-pack 'audio/recorder'") exec git-upload-pack '${repo}';;
  "git-upload-pack 'audio/codecs'") exec git-upload-pack '${child}';;
  "git-upload-pack 'audio/samples'") exec git-upload-pack '${leaf}';;
  *) exit 2;;
esac
`, { mode: 0o700 });
    process.env.GIT_SSH_COMMAND = ssh;
    await addLink(child, "samples", "data/samples", git(leaf, "rev-parse", "HEAD"), "../samples");
    const commit = git(child, "rev-parse", "HEAD");
    await addLink(repo, "codec", "vendor/codec", commit, "../codecs");

    const request = { kind: "branch-off", repoRoot: repo, sourceCheckout: repo, baseRef: "refs/heads/main",
      branch: "recording", slug: "recording", path: join(root, "recording"), untrusted: false } as const;
    store.setPodReady(empty.id, true);
    assert.equal(await store.claim(request, pool), undefined, "a zero-mount standby cannot follow a base that adds gitlinks");
    await store.refresh(empty.id);

    const reservation = await store.prepare("audio", repo, "main", pool);
    assert.deepEqual(reservation?.submodules?.map(({ module }) => module), ["codec", "codec/modules/samples"]);
    const cached = await store.prepare("audio", repo, "main", pool);
    assert.deepEqual(cached?.submodules?.map(({ commit }) => commit), [commit, git(leaf, "rev-parse", "HEAD")]);

    assert.ok(reservation?.submodules);
    assert.ok(cached?.submodules);
    await store.retire(cached.id);
    git(reservation.submodules[0]!.checkout, "symbolic-ref", "HEAD", "refs/heads/mismatched");
    store.setPodReady(reservation.id, true);
    assert.equal(await store.claim(request, pool), undefined, "a changed module checkout cannot claim its ready pod");

    git(child, "commit", "-qm", "new codec release", "--allow-empty");
    const updated = git(child, "rev-parse", "HEAD");
    await addLink(repo, "codec", "vendor/codec", updated, "../codecs");
    const refreshed = await store.prepare("audio", repo, "main", pool);
    assert.ok(refreshed);
    assert.equal(refreshed.submodules?.[0]?.commit, updated);

    git(repo, "config", "submodule.codec.url", "git@audio.example.test:audio/wrong");
    store.setPodReady(refreshed.id, true);
    assert.equal(await store.claim(request, pool), undefined, "a URL override invalidates a prepared claim");
    assert.equal(await store.prepare("audio", repo, "main", pool), undefined);
    git(repo, "config", "--unset", "submodule.codec.url");
    await addLink(repo, "codec", "vendor/codec", commit, "file:///tmp/other");
    assert.equal(await store.prepare("audio", repo, "main", pool), undefined);
    const cold = await store.prepare("audio", repo, "main", null);
    assert.ok(cold);
    assert.equal(cold.submodules, undefined);
  } finally {
    if (previous === undefined) delete process.env.GIT_SSH_COMMAND;
    else process.env.GIT_SSH_COMMAND = previous;
    await rm(root, { force: true, recursive: true });
  }
});
