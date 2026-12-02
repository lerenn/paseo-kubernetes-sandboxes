import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Configuration } from "../shared/settings.js";
import type { PoolKey, Reservation, ReservationStore } from "./prepared-worktree.js";
import { createWarmPlanner } from "./warm-pool.js";

function fakeStore() {
  const reservations = new Map<string, Reservation>();
  let next = 0;
  const store = {
    list: () => [...reservations.values()].map((r) => ({ ...r })),
    async load() {},
    async prepare(projectId: string, repo: string, ref: string, pool: PoolKey | null) {
      const id = String(++next).padStart(32, "0");
      const r: Reservation = {
        id, projectId, repo, ref: ref.startsWith("refs/") ? ref : `refs/heads/${ref}`, commit: "c", pool,
        commonDir: repo + "/.git", path: `/wt/hash/${id}`, phase: "ready", created: Date.now(),
      };
      reservations.set(id, r);
      return { ...r };
    },
    async claim() { return undefined; },
    async retire(id: string) { reservations.delete(id); },
  };
  return { store: store as unknown as ReservationStore, reservations };
}

test("each controller profile keeps warmPoolCount checkouts for its most recent targets and publishes them", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "planner-"));
  // Track no real provider files from the developer's home.
  const home = process.env.HOME;
  process.env.HOME = root;
  try {
    const repos: Record<string, string> = {};
    for (const name of ["one", "two"]) {
      const repo = join(root, name);
      await mkdir(repo);
      execFileSync("git", ["-C", repo, "init", "-q", "-b", "main"]);
      await writeFile(join(repo, "f"), name);
      execFileSync("git", ["-C", repo, "add", "f"]);
      execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "i"]);
      repos[name] = repo;
    }
    const { store, reservations } = fakeStore();
    const connection = { id: "lab", name: "Lab", controllerUrl: "https://gateway.test", tokenFile: "/token", gateway: true };
    const published: { profile: string; reservations: { id: string; root: string; gitDir: string; claimed: boolean }[] }[] = [];
    let counts: Record<string, number> = { docker: 2 };
    const assigned = new Set<string>();
    const planner = createWarmPlanner({
      syncCredentials: async () => {},
      credentialRevision: async () => "0".repeat(64),
      configuration: async () => ({ connections: [connection] }) as unknown as Configuration,
      store, stateDirectory: join(root, "state"), intervalMs: 3_600_000,
      discover: async () => Object.entries(counts).map(([id, warmPoolCount]) =>
        ({ id, label: id, privileged: id === "docker", warmPoolCount })),
      publish: async (_connection, body) => {
        const request = body as (typeof published)[number];
        published.push(request);
        return { reservations: request.reservations.map(({ id }) => ({ id, state: assigned.has(id) ? "assigned" : "ready" })) };
      },
    });
    await planner.start();
    const docker = { connectionId: "lab", profile: "docker" };
    // Nothing is prepared until New workspace names a target; the empty list retires old standbys.
    await planner.reconcileNow();
    assert.equal(published.at(-1)?.profile, "docker");
    assert.deepEqual(published.at(-1)?.reservations, []);

    await planner.draft("p1", repos.one!, "main", docker);
    assert.deepEqual(planner.preference(repos.one!, "refs/heads/main"), docker);
    for (let i = 0; i < 4; i++) await planner.reconcileNow();
    assert.deepEqual(store.list().map((r) => [r.repo, r.ref, r.pool?.profile]),
      [[repos.one, "refs/heads/main", "docker"], [repos.one, "refs/heads/main", "docker"]]);
    const last = published.at(-1)!;
    assert.deepEqual(last.reservations.map(({ root, gitDir, claimed }) => [root.startsWith("/wt/hash/"), gitDir, claimed]),
      [[true, repos.one + "/.git", false], [true, repos.one + "/.git", false]]);

    // A second target shares the slots round-robin.
    await planner.created("p2", repos.two!, "main", docker);
    for (let i = 0; i < 4; i++) await planner.reconcileNow();
    assert.deepEqual(store.list().map((r) => r.repo).sort(), [repos.one, repos.two].sort());

    // A claimed checkout is published as claimed until the controller reports it assigned.
    const [claimed] = store.list();
    reservations.get(claimed!.id)!.phase = "claimed";
    reservations.get(claimed!.id)!.claimedAt = Date.now();
    await planner.reconcileNow();
    assert.ok(published.at(-1)!.reservations.some(({ id, claimed: c }) => id === claimed!.id && c));
    assigned.add(claimed!.id);
    await planner.reconcileNow();
    assert.ok(!store.list().some((r) => r.id === claimed!.id));
    for (let i = 0; i < 3; i++) await planner.reconcileNow();
    assert.equal(store.list().filter((r) => r.phase === "ready").length, 2);

    planner.stop();

    // Disabling the pool retires its unclaimed checkouts.
    counts = {};
    const restarted = createWarmPlanner({
      syncCredentials: async () => {},
      credentialRevision: async () => "0".repeat(64),
      configuration: async () => ({ connections: [connection] }) as unknown as Configuration,
      store, stateDirectory: join(root, "state"), intervalMs: 3_600_000,
      discover: async () => [], publish: async () => ({ reservations: [] }),
    });
    await restarted.start();
    await restarted.reconcileNow();
    restarted.stop();
    assert.deepEqual(store.list().filter((r) => r.phase === "ready"), []);
  } finally {
    process.env.HOME = home;
    await rm(root, { recursive: true, force: true });
  }
});

test("a Local draft prepares one unbound checkout and is preferred for claims", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "planner-"));
  try {
    const repo = join(root, "repo");
    await mkdir(repo);
    execFileSync("git", ["-C", repo, "init", "-q", "-b", "main"]);
    await writeFile(join(repo, "f"), "x");
    execFileSync("git", ["-C", repo, "add", "f"]);
    execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "i"]);
    const { store } = fakeStore();
    const planner = createWarmPlanner({
      syncCredentials: async () => {},
      credentialRevision: async () => "0".repeat(64),
      configuration: async () => ({ connections: [] }) as unknown as Configuration,
      store, stateDirectory: join(root, "state"), intervalMs: 3_600_000,
    });
    await planner.start();
    await planner.draft("p", repo, "main", "local");
    await planner.reconcileNow();
    await planner.reconcileNow();
    planner.stop();
    assert.deepEqual(store.list().map((r) => [r.repo, r.pool]), [[repo, null]]);
    assert.equal(planner.preference(repo, "refs/heads/main"), null);
    assert.equal(planner.preference(repo, "refs/heads/other"), undefined);
    // The created workspace's actual Execution overrides the draft.
    await planner.created("p", repo, "main", { connectionId: "lab", profile: "docker" });
    assert.deepEqual(planner.preference(repo, "refs/heads/main"), { connectionId: "lab", profile: "docker" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the planner keeps the credential mirror current even without warm pools", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "planner-sync-"));
  let syncs = 0;
  const planner = createWarmPlanner({
    syncCredentials: async () => { syncs++; },
    credentialRevision: async () => "0".repeat(64),
    configuration: async () => ({ connections: [] }) as unknown as Configuration,
    store: fakeStore().store, stateDirectory: join(root, "state"), intervalMs: 3_600_000, credentialIntervalMs: 10,
  });
  try {
    await planner.start();
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.ok(syncs >= 3, `synced ${syncs} times`);
  } finally {
    planner.stop();
    await rm(root, { recursive: true, force: true });
  }
});
