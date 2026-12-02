import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { createReservationStore, projectHash } from "./prepared-worktree.js";

const exists = (path: string) => lstat(path).then(() => true, () => false);

async function fixture() {
  const root = await mkdtemp(join(await realpath(tmpdir()), "reserved-checkout-"));
  const repo = join(root, "repo");
  const base = join(root, "home", "worktrees");
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" }).toString().trim();
  await mkdir(repo);
  git("init", "-q", "-b", "main");
  await writeFile(join(repo, "file"), "first");
  git("add", "file");
  git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "base");
  git("branch", "other");
  const request = (branch: string, baseRef = "refs/heads/main") => ({
    kind: "branch-off" as const, repoRoot: repo, sourceCheckout: repo, untrusted: false,
    slug: branch, branch, path: join(base, projectHash(repo), branch), baseRef,
  });
  return { root, repo, base, git, request, cleanup: () => rm(root, { recursive: true, force: true }) };
}

const listed = (git: (...args: string[]) => string) =>
  git("worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree ")).map((line) => line.slice(9));

test("a parked reservation is invisible to git worktree list, survives prune and gc, and is adopted in place", async () => {
  const f = await fixture();
  let podProcess: ReturnType<typeof spawn> | undefined;
  try {
    const store = createReservationStore(f.base);
    const reserved = await store.prepare("project", f.repo, "main", { connectionId: "c", profile: "docker" });
    assert.ok(reserved);
    assert.equal(reserved.path, join(f.base, projectHash(f.repo), reserved.id));
    assert.equal(reserved.ref, "refs/heads/main");
    assert.equal(reserved.commonDir, join(f.repo, ".git"));
    assert.deepEqual(listed(f.git), [f.repo]);
    assert.equal(await exists(join(f.repo, ".git", "worktrees", reserved.id)), false);
    f.git("worktree", "prune");
    f.git("gc", "-q", "--prune=now");
    const inode = (await stat(reserved.path)).ino;

    // Simulate the warm pod: a mount namespace created while parked, with the worktree and the
    // repository's .git bind-mounted at their own paths (as kubelet does for exact subPath mounts),
    // and nothing else of the daemon filesystem visible. It runs Git only after the claim.
    // Outside the hidden tree, so both sides see it.
    const gate = join(await mkdtemp(join(await realpath(tmpdir()), "pod-gate-")), "claimed");
    const script = `
      set -e
      stage=$(mktemp -d)
      mkdir -p "$stage/worktree" "$stage/git"
      mount --bind "$P" "$stage/worktree"
      mount --bind "$G" "$stage/git"
      mount -t tmpfs none "$ROOT"
      mkdir -p "$P" "$G"
      mount --bind "$stage/worktree" "$P"
      mount --bind "$stage/git" "$G"
      echo mounted
      while [ ! -e "$GATE" ]; do sleep 0.05; done
      git -c safe.directory='*' -C "$P" rev-parse --abbrev-ref HEAD
      git -c safe.directory='*' -C "$P" status --porcelain
      echo change > "$P/pod-file"
      git -c safe.directory='*' -C "$P" add pod-file
      git -c safe.directory='*' -C "$P" status --porcelain
    `;
    const podView = spawnSync("unshare", ["-rm", "true"]).status === 0;
    let pod: ReturnType<typeof spawn> | undefined;
    let output = "";
    if (podView) {
      pod = spawn("unshare", ["-rm", "sh", "-c", script], {
        env: { ...process.env, P: reserved.path, G: reserved.commonDir, ROOT: f.root, GATE: gate },
      });
      podProcess = pod;
      pod.stdout!.on("data", (chunk) => { output += chunk; });
      pod.stderr!.on("data", (chunk) => { output += chunk; });
      for (let i = 0; i < 200 && !output.includes("mounted"); i++) await new Promise((r) => setTimeout(r, 25));
      assert.match(output, /mounted/);
    }

    assert.equal(await store.claim({ ...f.request("untrusted"), untrusted: true }), undefined);
    assert.equal(await store.claim(f.request("wrong-base", "refs/heads/other")), undefined);
    const claimed = await store.claim(f.request("feature"), { connectionId: "c", profile: "docker" });
    assert.deepEqual(claimed, { type: "created", path: reserved.path });
    assert.equal((await stat(reserved.path)).ino, inode);
    assert.equal(f.git("-C", reserved.path, "symbolic-ref", "--short", "HEAD"), "feature");
    assert.ok(listed(f.git).includes(reserved.path));
    assert.equal(await store.claim(f.request("again")), undefined);
    assert.equal(store.list()[0]?.phase, "claimed");

    if (pod) {
      await writeFile(gate, "");
      const code = await new Promise((resolve) => pod!.on("exit", resolve));
      assert.equal(code, 0, output);
      assert.match(output, /^feature$/m);
      assert.match(output, /^A  pod-file$/m);
    }
    // The daemon sees what the pod staged: one shared index.
    assert.match(f.git("-C", reserved.path, "status", "--porcelain"), podView ? /^A  pod-file$/m : /^$/);
  } finally {
    podProcess?.kill();
    await f.cleanup();
  }
});

test("a changed checkout falls back to native creation and is retained, never deleted", async () => {
  const f = await fixture();
  try {
    const store = createReservationStore(f.base);
    const reserved = (await store.prepare("project", f.repo, "main", null))!;
    await writeFile(join(reserved.path, "local-data"), "keep");
    assert.equal(await store.claim(f.request("feature")), undefined);
    assert.equal(await readFile(join(reserved.path, "local-data"), "utf8"), "keep");
    assert.equal(store.list()[0]?.phase, "retained");
    assert.notEqual(f.git("branch", "--list", "feature"), "feature");
  } finally {
    await f.cleanup();
  }
});

test("retire removes an untouched reservation, its parked metadata and its record", async () => {
  const f = await fixture();
  try {
    const store = createReservationStore(f.base);
    const reserved = (await store.prepare("project", f.repo, "main", null))!;
    await store.retire(reserved.id);
    assert.equal(await exists(reserved.path), false);
    assert.deepEqual(await readdir(join(f.repo, ".git", "paseo-sandbox-reserved")), []);
    assert.deepEqual((await readdir(join(f.base, ".sandbox-reservations"))).filter((n) => n.endsWith(".json")), []);
    assert.deepEqual(listed(f.git), [f.repo]);
  } finally {
    await f.cleanup();
  }
});

test("restart recovers interrupted claims and preparations and sweeps orphaned parked checkouts", async () => {
  const f = await fixture();
  try {
    const first = createReservationStore(f.base);
    const records = join(f.base, ".sandbox-reservations");
    const interrupted = (await first.prepare("project", f.repo, "main", null))!;
    const adopted = (await first.prepare("project", f.repo, "main", null))!;
    const orphan = (await first.prepare("project", f.repo, "main", null))!;
    const kept = (await first.prepare("project", f.repo, "main", null))!;
    // Crash after unparking, before the branch was created: still detached and clean.
    for (const r of [interrupted, adopted]) {
      await mkdir(join(f.repo, ".git", "worktrees"), { recursive: true });
      execFileSync("mv", [join(f.repo, ".git", "paseo-sandbox-reserved", r.id), join(f.repo, ".git", "worktrees", r.id)]);
      await writeFile(join(records, `${r.id}.json`), JSON.stringify({ ...r, phase: "claiming" }));
    }
    // Crash after the branch was created: the checkout belongs to the new workspace.
    f.git("-C", adopted.path, "switch", "-q", "-c", "adopted");
    // Crash before the record was written: a parked checkout with no record.
    await rm(join(records, `${orphan.id}.json`));

    const second = createReservationStore(f.base);
    await second.load();
    assert.equal(await exists(interrupted.path), false);
    assert.equal(await exists(orphan.path), false);
    assert.equal(await exists(adopted.path), true);
    assert.equal(await exists(kept.path), true);
    const phases = Object.fromEntries(second.list().map((r) => [r.id, r.phase]));
    assert.deepEqual(phases, { [adopted.id]: "claimed", [kept.id]: "ready" });
    assert.deepEqual(listed(f.git).sort(), [f.repo, adopted.path].sort());
    assert.deepEqual((await second.claim(f.request("feature")))?.path, kept.path);
  } finally {
    await f.cleanup();
  }
});

test("an existing or invalid branch name leaves every reservation ready", async () => {
  const f = await fixture();
  try {
    const store = createReservationStore(f.base);
    const reserved = (await store.prepare("project", f.repo, "main", null))!;
    assert.equal(await store.claim(f.request("other")), undefined);
    assert.equal(await store.claim(f.request("bad..name")), undefined);
    assert.deepEqual(store.list().map((r) => r.phase), ["ready"]);
    assert.equal(await exists(reserved.path), true);
    assert.deepEqual(listed(f.git), [f.repo]);
    assert.equal((await store.claim(f.request("fresh")))?.path, reserved.path);
  } finally {
    await f.cleanup();
  }
});

test("a reservation is never both retired and claimed", async () => {
  const f = await fixture();
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      const store = createReservationStore(join(f.base, String(attempt)));
      const reserved = (await store.prepare("project", f.repo, "main", null))!;
      const [claimed] = await Promise.all([store.claim(f.request(`race-${attempt}`)), store.retire(reserved.id)]);
      if (claimed) {
        assert.equal(await exists(claimed.path), true);
        assert.equal(f.git("-C", claimed.path, "symbolic-ref", "--short", "HEAD"), `race-${attempt}`);
      } else {
        assert.equal(await exists(reserved.path), false);
      }
    }
  } finally {
    await f.cleanup();
  }
});

test("a claim for another Execution releases the reservation's warm pod", async () => {
  const f = await fixture();
  try {
    const store = createReservationStore(f.base);
    await store.prepare("project", f.repo, "main", { connectionId: "c", profile: "docker" });
    await store.claim(f.request("local-work"), null);
    assert.deepEqual(store.list().map((r) => [r.phase, r.released]), [["claimed", true]]);
  } finally {
    await f.cleanup();
  }
});

const commitOnMain = async (f: Awaited<ReturnType<typeof fixture>>, content: string) => {
  await writeFile(join(f.repo, "file"), content);
  f.git("add", "file");
  f.git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", content);
  return f.git("rev-parse", "HEAD");
};

test("a base that moves between prepare and claim is followed in place: same checkout, same reservation", async () => {
  const f = await fixture();
  try {
    const store = createReservationStore(f.base);
    const reserved = (await store.prepare("project", f.repo, "main", { connectionId: "c", profile: "docker" }))!;
    const inode = (await stat(reserved.path)).ino;
    // Paseo's create flow fetched: the base now points at a newer commit.
    const moved = await commitOnMain(f, "second");
    const claimed = await store.claim(f.request("feature"), { connectionId: "c", profile: "docker" });
    assert.deepEqual(claimed, { type: "created", path: reserved.path });
    assert.equal((await stat(reserved.path)).ino, inode);
    assert.equal(f.git("-C", reserved.path, "rev-parse", "HEAD"), moved);
    assert.equal(f.git("-C", reserved.path, "symbolic-ref", "--short", "HEAD"), "feature");
    assert.equal(await readFile(join(reserved.path, "file"), "utf8"), "second");
    assert.equal(f.git("-C", reserved.path, "status", "--porcelain"), "");
    // Same reservation, so the controller keeps (and the launch claims) the same warm pod.
    assert.deepEqual(store.list().map((r) => [r.id, r.phase, r.commit]), [[reserved.id, "claimed", moved]]);
  } finally {
    await f.cleanup();
  }
});

test("refresh follows a moved base without unparking the reservation for long or replacing it", async () => {
  const f = await fixture();
  try {
    const store = createReservationStore(f.base);
    const reserved = (await store.prepare("project", f.repo, "main", null))!;
    const inode = (await stat(reserved.path)).ino;
    await store.refresh(reserved.id);
    assert.equal(store.list()[0]?.commit, reserved.commit, "no move, no change");
    const moved = await commitOnMain(f, "second");
    await store.refresh(reserved.id);
    assert.deepEqual(store.list().map((r) => [r.id, r.phase, r.commit]), [[reserved.id, "ready", moved]]);
    assert.deepEqual(listed(f.git), [f.repo], "still parked");
    assert.equal((await stat(reserved.path)).ino, inode);
    // A restarted store reads the refreshed commit and still claims in place.
    const restarted = createReservationStore(f.base);
    await restarted.load();
    assert.equal((await restarted.claim(f.request("feature")))?.path, reserved.path);
    assert.equal(f.git("-C", reserved.path, "rev-parse", "HEAD"), moved);
  } finally {
    await f.cleanup();
  }
});

test("when the base cannot be updated in place the reservation and its pod are kept", async () => {
  const f = await fixture();
  try {
    const store = createReservationStore(f.base);
    const reserved = (await store.prepare("project", f.repo, "main", null))!;
    await commitOnMain(f, "second");
    // The checkout cannot be written: the in-place update fails, Paseo checks out normally.
    execFileSync("chmod", ["0555", reserved.path]);
    try {
      assert.equal(await store.claim(f.request("feature")), undefined);
    } finally {
      execFileSync("chmod", ["0755", reserved.path]);
    }
    assert.deepEqual(store.list().map((r) => [r.id, r.phase, r.commit]), [[reserved.id, "ready", reserved.commit]]);
    assert.deepEqual(listed(f.git), [f.repo], "re-parked");
    assert.equal(f.git("branch", "--list", "feature"), "");
    // Once writable again, the next claim follows the base in place.
    assert.equal((await store.claim(f.request("feature")))?.path, reserved.path);
  } finally {
    await f.cleanup();
  }
});

test("legacy prepared checkouts are removed only when unused, unchanged and pushed", async () => {
  const f = await fixture();
  try {
    const store = createReservationStore(f.base);
    const project = join(f.base, projectHash(f.repo));
    await mkdir(project, { recursive: true });
    f.git("update-ref", "refs/remotes/origin/main", "main");
    await writeFile(join(f.repo, ".gitignore"), "node_modules/\n");
    f.git("add", ".gitignore");
    f.git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "ignore");
    f.git("update-ref", "refs/remotes/origin/main", "main");
    const legacy = (n: number) => `paseo-prepared-0000000${n}-0000-4000-8000-000000000000`;
    for (let n = 1; n <= 6; n++) f.git("worktree", "add", "-q", "-b", legacy(n), join(project, legacy(n)), "main");
    const path = (n: number) => join(project, legacy(n));
    // 1: unused, only ignored setup output -> removed.
    await mkdir(join(path(1), "node_modules"));
    await writeFile(join(path(1), "node_modules", "x"), "x");
    // 2: a workspace's directory -> kept.
    // 3: has a change -> kept.
    await writeFile(join(path(3), "work.txt"), "user work");
    // 4: renamed branch (claimed and used) -> kept.
    f.git("-C", path(4), "branch", "-m", "my-feature");
    // 5: a local commit on no remote branch -> kept.
    await writeFile(join(path(5), "file"), "local");
    f.git("-C", path(5), "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qam", "local");
    // 6: directory deleted by hand, metadata left behind -> metadata removed.
    await rm(path(6), { recursive: true, force: true });
    // An unregistered leftover directory -> kept.
    await mkdir(join(project, legacy(7)));

    const result = await store.sweepLegacy(f.repo, [path(2), f.repo]);
    assert.deepEqual(result.removed, [path(1)]);
    assert.deepEqual(Object.fromEntries(result.kept.map(({ path: p, reason }) => [basename(p), reason])), {
      [legacy(2)]: "used by a workspace",
      [legacy(3)]: "has changes",
      [legacy(4)]: "not on its own prepared branch",
      [legacy(5)]: "has commits on no remote branch",
      [legacy(7)]: "not a registered Git worktree",
    });
    assert.equal(await exists(path(1)), false);
    assert.equal(f.git("branch", "--list", legacy(1)), "");
    assert.equal(await readFile(join(path(3), "work.txt"), "utf8"), "user work");
    assert.ok(!listed(f.git).includes(path(6)));
    assert.deepEqual(listed(f.git).sort(), [f.repo, path(2), path(3), path(4), path(5)].sort());
  } finally {
    await f.cleanup();
  }
});
