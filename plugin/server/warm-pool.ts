import { lifecycle } from "./lifecycle-log.js";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { z } from "zod";
import type { WarmPreparation } from "../shared/contracts.js";
import { isConfigured, type Configuration, type NamedConnection } from "../shared/settings.js";
import { createWarmSizing, type WarmBounds, type WarmOutcome } from "./warm-sizing.js";
import { call, profiles } from "./controller.js";
import { createBaseFetcher, type BaseFetcher } from "./base-fetch.js";
import { credentialRevision } from "./provider-files.js";
import { syncCredentialMirror } from "./credential-mirror.js";
import { prepareGitProtection } from "./git.js";
import { checkPreparedSubmodules } from "./warm-checkout.js";
import { discoverSshFiles, type SshSetting } from "./ssh-files.js";
import { qualifyBaseRef, type PoolKey, type Reservation, type ReservationStore } from "./prepared-worktree.js";

// How warm pods pick a project and base ref:
// every New workspace draft signal and every created workspace records (project, base branch) as the
// most recent target of its execution profile. Each controller profile with warmPoolCount = N keeps N
// reserved checkouts, assigned round-robin to its N most recently used targets (unused for 7 days
// expires). A draft for a target without any reserved checkout also prepares one unbound checkout,
// kept for 10 minutes, so Local and cold launches still skip the Git checkout.

const targetTtlMs = 7 * 24 * 60 * 60_000;
const draftTtlMs = 5 * 60_000;
const unboundTtlMs = 10 * 60_000;
const claimedGraceMs = 10 * 60_000;
const profileCacheMs = 60_000;

type PoolSettings = { count: number; ssh?: SshSetting; bounds?: WarmBounds };
type PoolSizing = { estimator: ReturnType<typeof createWarmSizing>; preparing: Map<string, number>; target?: number };

type Target = { projectId: string; repo: string; ref: string; pool: PoolKey | null; lastUsed: number };
const targetSchema = z.object({
  projectId: z.string(), repo: z.string(), ref: z.string(), lastUsed: z.number(),
  pool: z.object({ connectionId: z.string(), profile: z.string() }).nullable(),
});
const states = z.object({ reservations: z.array(z.object({
  id: z.string(), state: z.string(),
  // Why the controller replaced this reservation's warm pod (newer controllers; older ones omit it).
  replaced: z.object({ reason: z.string(), detail: z.string().optional() }).optional(),
})) });
const sameKey = (a: PoolKey | null, b: PoolKey | null) =>
  a === b || (a !== null && b !== null && a.connectionId === b.connectionId && a.profile === b.profile);
const sameTarget = (a: { repo: string; ref: string }, b: { repo: string; ref: string }) => a.repo === b.repo && a.ref === b.ref;

export type Execution = "local" | { connectionId: string; profile: string } | undefined;
const poolOf = (execution: Execution): PoolKey | null =>
  execution && execution !== "local" ? { connectionId: execution.connectionId, profile: execution.profile } : null;

export function createWarmPlanner(options: {
  configuration(): Promise<Configuration>;
  store: ReservationStore;
  stateDirectory: string;
  discover?: typeof profiles;
  publish?: (connection: NamedConnection, body: unknown) => Promise<unknown>;
  syncCredentials?: () => Promise<unknown>;
  // The launch's Git checks for a reservation before its warm pod is offered (tests substitute it).
  protectGit?: typeof prepareGitProtection;
  sshFiles?: typeof discoverSshFiles;
  credentialRevision?: typeof credentialRevision;
  credentialIntervalMs?: number;
  intervalMs?: number;
  backgroundPreparation?: boolean;
  // Background fetch of reserved bases; `false` disables it (tests).
  fetcher?: BaseFetcher | false;
  log?: (message: string) => void;
}) {
  const { store, stateDirectory } = options;
  const discover = options.discover ?? profiles;
  const publish = options.publish ?? ((connection, body) => call(connection, "PUT", "/v1/warm-pool", body, 5_000));
  const targetsFile = join(stateDirectory, "targets.json");
  const log = options.log ?? ((message: string) => console.error(message));
  const publishFailures = new Set<string>();
  const eligibility = new Map<string, boolean>();
  const podStates = new Map<string, { state: string; replaced: boolean }>();
  let targets: Target[] = [];
  let draft: { repo: string; ref: string; projectId: string; pool: PoolKey | null; at: number } | undefined;
  const creating = new Map<string, { pool: PoolKey | null; at: number }>();
  const profileCache = new Map<string, { at: number; counts: Map<string, PoolSettings> }>();
  const sizing = new Map<string, PoolSizing>();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // A fetched base that moved triggers a pass, whose locked refresh moves the parked checkouts.
  const fetcher = options.fetcher === false ? undefined
    : options.fetcher ?? createBaseFetcher({ onMoved: () => schedule(0), urlFile: join(stateDirectory, "fetch-urls.json") });
  let running: Promise<void> = Promise.resolve();
  let preparation: Promise<void> | undefined;
  const prepareRetry = new Map<string, number>();

  async function loadTargets() {
    try {
      targets = z.array(targetSchema).parse(JSON.parse(await readFile(targetsFile, "utf8")));
    } catch {
      targets = [];
    }
  }
  async function saveTargets() {
    await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
    await writeFile(targetsFile + ".tmp", JSON.stringify(targets), { mode: 0o600 });
    await rename(targetsFile + ".tmp", targetsFile);
  }

  async function use(projectId: string, repo: string, ref: string, execution: Execution, isDraft: boolean) {
    const qualified = await qualifyBaseRef(repo, ref);
    if (!qualified) return;
    const pool = poolOf(execution);
    const target = { projectId, repo, ref: qualified, pool, lastUsed: Date.now() };
    if (isDraft) draft = { ...target, at: Date.now() };
    // The creation request carries the workspace's actual Execution; it wins over any draft.
    else creating.set(JSON.stringify([repo, qualified]), { pool, at: Date.now() });
    targets = [target, ...targets.filter((entry) => !(sameKey(entry.pool, pool) && sameTarget(entry, target)))]
      .filter((entry) => entry.lastUsed > Date.now() - targetTtlMs).slice(0, 256);
    await saveTargets().catch(() => undefined);
    schedule(0);
  }

  async function warmCounts(connection: NamedConnection) {
    const cached = profileCache.get(connection.id);
    if (cached && cached.at > Date.now() - profileCacheMs) return cached.counts;
    const counts = new Map<string, PoolSettings>((await discover(connection, 5_000))
      .filter((profile) => profile.warmPoolSizing || (profile.warmPoolCount ?? 0) > 0)
      .map((profile) => [profile.id, { count: profile.warmPoolCount ?? 0, ssh: profile.ssh, bounds: profile.warmPoolSizing }]));
    profileCache.set(connection.id, { at: Date.now(), counts });
    return counts;
  }

  // Desired reserved checkouts for one controller profile, as (target, count).
  function desired(pool: PoolKey, count: number) {
    const recent = targets.filter((entry) => sameKey(entry.pool, pool) && entry.lastUsed > Date.now() - targetTtlMs)
      .sort((a, b) => b.lastUsed - a.lastUsed).slice(0, count);
    const slots = new Map<string, { target: Target; count: number }>();
    for (let index = 0; recent.length && index < count; index++) {
      const target = recent[index % recent.length]!;
      const key = JSON.stringify([target.repo, target.ref]);
      slots.set(key, { target, count: (slots.get(key)?.count ?? 0) + 1 });
    }
    return slots;
  }

  async function reconcile() {
    const config = await options.configuration();
    // Fetch the remote-tracking bases of reserved checkouts in the background.
    const fetchTargets = new Map(store.list()
      .filter((r) => (r.phase === "ready" || r.phase === "refreshing") && r.ref.startsWith("refs/remotes/"))
      .map((r) => [JSON.stringify([r.repo, r.ref]), { repo: r.repo, ref: r.ref }]));
    void fetcher?.tick([...fetchTargets.values()]).catch(() => undefined);
    // Follow moved bases in place first; the warm pods mount the same paths and stay.
    for (const r of store.list()) if (r.phase === "ready") await store.refresh(r.id).catch(() => undefined);
    const reservations = store.list();
    const pools = new Map<string, PoolSettings & { pool: PoolKey; connection: NamedConnection }>();
    for (const connection of config.connections.filter(isConfigured)) {
      try {
        for (const [profile, settings] of await warmCounts(connection)) {
          pools.set(JSON.stringify([connection.id, profile]), { pool: { connectionId: connection.id, profile }, ...settings, connection });
        }
      } catch {
        // An unreachable controller keeps its reservations until it answers again.
        for (const r of reservations) if (r.pool?.connectionId === connection.id) {
          pools.set(JSON.stringify([connection.id, r.pool.profile]), { pool: r.pool, count: -1, connection });
        }
      }
    }
    for (const key of publishFailures) if (!pools.has(key)) publishFailures.delete(key);
    const activeIds = new Set(store.list().map(({ id }) => id));
    for (const id of eligibility.keys()) if (!activeIds.has(id)) eligibility.delete(id);
    for (const id of podStates.keys()) if (!activeIds.has(id)) podStates.delete(id);
    for (const [key, until] of prepareRetry) if (until <= Date.now()) prepareRetry.delete(key);
    for (const key of sizing.keys()) {
      const pool = pools.get(key);
      if (!pool || (pool.count >= 0 && !pool.bounds)) sizing.delete(key);
    }
    let prepared = false;
    let synced = false;
    const prepareOnce = async (target: { projectId: string; repo: string; ref: string }, pool: PoolKey | null) => {
      const key = JSON.stringify([target.repo, target.ref, pool]);
      if (prepared || stopped || preparation || (prepareRetry.get(key) ?? 0) > Date.now()) return;
      prepared = true;
      const started = Date.now();
      preparation = store.prepare(target.projectId, target.repo, target.ref, pool).catch(() => undefined)
        .then((reservation) => {
          if (reservation) {
            prepareRetry.delete(key);
            if (pool) sizing.get(JSON.stringify([pool.connectionId, pool.profile]))?.preparing.set(reservation.id, started);
          } else {
            prepareRetry.set(key, Date.now() + 30_000);
          }
        }).finally(() => {
          preparation = undefined;
          schedule(0);
        });
      if (!options.backgroundPreparation) await preparation;
    };

    for (const [poolName, { pool, count, connection, ssh, bounds }] of pools) {
      let dynamic = sizing.get(poolName);
      let targetCount = count;
      if (bounds) {
        if (!dynamic) {
          dynamic = { estimator: createWarmSizing(), preparing: new Map() };
          sizing.set(poolName, dynamic);
        }
        const { target, eligible, p90 } = dynamic.estimator.size(bounds, count, Date.now());
        if (dynamic.target !== target) {
          log(JSON.stringify({ msg: "warm pool target changed", action: "warm-pool-target", profile: pool.profile,
            connection: connection.id, target, eligibleLaunches: eligible, p90LeadMs: p90 ?? null }));
          dynamic.target = target;
        }
        targetCount = target;
      }
      const mine = reservations.filter((r) => sameKey(r.pool, pool));
      if (targetCount >= 0) {
        const slots = desired(pool, targetCount);
        // Retained checkouts are kept for inspection but no longer hold a slot.
        const open = mine.filter((r) => r.phase === "ready" || r.phase === "preparing" || r.phase === "refreshing");
        for (const r of open) {
          const slot = slots.get(JSON.stringify([r.repo, r.ref]));
          if (slot && slot.count > 0) slot.count--;
          else if (r.phase === "ready") {
            await store.retire(r.id);
            dynamic?.preparing.delete(r.id);
          }
        }
        for (const { target, count: missing } of slots.values()) {
          if (missing > 0) await prepareOnce(target, pool);
        }
      }
      // Publish ready and recently claimed checkouts; the controller keeps one pod per unclaimed checkout.
      const candidates = store.list().filter((r) => sameKey(r.pool, pool) &&
        (r.phase === "ready" || r.phase === "refreshing" || (r.phase === "claimed" && !r.released && (r.claimedAt ?? 0) > Date.now() - claimedGraceMs)));
      // A warm pod mounts its checkout's Git metadata before any launch, so it gets the launch's checks
      // first. An unclaimed reservation's admin directory is parked.
      const published: typeof candidates = [];
      for (const r of candidates) {
        if (r.phase === "claimed") { published.push(r); continue; }
        const identity = { reservationId: r.id, connectionId: pool.connectionId, profile: pool.profile };
        try {
          await (options.protectGit ?? prepareGitProtection)({ root: r.path, commonDir: r.commonDir, layout: "linked", admin: r.id, parked: true });
          if (r.submodules) await checkPreparedSubmodules(r, r.submodules, false);
          published.push(r);
          if (eligibility.get(r.id) !== true) lifecycle("reservation", "eligible", identity, { write: log });
          eligibility.set(r.id, true);
        } catch {
          store.setPodReady?.(r.id, false);
          if (r.submodules) await store.retire(r.id);
          if (eligibility.get(r.id) !== false) lifecycle("reservation", "ineligible", identity, { reason: "checkout-mismatch", write: log });
          eligibility.set(r.id, false);
        }
      }
      if (dynamic) {
        for (const [id, started] of dynamic.preparing) {
          if (!candidates.some((r) => r.id === id && r.phase !== "claimed") || Date.now() - started > 30 * 60_000) {
            dynamic.preparing.delete(id);
          }
        }
      }
      try {
        // Keep sandbox credentials current before any warm pod is created from them.
        if (!synced) {
          synced = true;
          await (options.syncCredentials ?? syncCredentialMirror)().catch(() => undefined);
        }
        const response = states.parse(await publish(connection, {
          profile: pool.profile,
          credentialRevision: await (options.credentialRevision ?? credentialRevision)(pool.connectionId, pool.profile),
          reservations: published.map((r) => ({
            id: r.id, root: r.path, gitDir: r.commonDir, claimed: r.phase === "claimed",
            ...(r.submodules?.length && { submodules: r.submodules.map(({ module, admin }) => ({ module, admin })) }),
          })),
          // The same SSH files a launch would offer, so a warm pod matches it.
          ...(ssh && { ssh: await (options.sshFiles ?? discoverSshFiles)(ssh).catch(() => []) }),
        }));
        const identity = { connectionId: pool.connectionId, profile: pool.profile };
        if (publishFailures.delete(poolName)) lifecycle("pool", "ready", identity, { write: log });
        const reported = new Map(response.reservations.map((entry) => [entry.id, entry.state]));
        for (const { id } of published) store.setPodReady?.(id, reported.get(id) === "ready");
        for (const { id, state, replaced } of response.reservations) {
          const started = dynamic?.preparing.get(id);
          if (dynamic && state === "ready" && started !== undefined && published.some((r) => r.id === id && r.phase !== "claimed")) {
            dynamic.estimator.ready(started, Date.now());
            dynamic.preparing.delete(id);
          }
          if (!activeIds.has(id) && !published.some((entry) => entry.id === id)) continue;
          const reservation = { ...identity, reservationId: id };
          const previous = podStates.get(id);
          if (replaced && !previous?.replaced) lifecycle("pool", "retry", reservation, {
            reason: replaced.reason === "revision-mismatch" ? "revision-mismatch" : "other", write: log,
          });
          if (state !== previous?.state && (state === "starting" || state === "ready" || state === "assigned")) {
            lifecycle("pool", state, reservation, { write: log });
          }
          podStates.set(id, { state, replaced: Boolean(replaced) });
          if (state === "assigned") await store.retire(id);
        }
      } catch {
        for (const { id } of published) store.setPodReady?.(id, false);
        if (!publishFailures.has(poolName)) {
          publishFailures.add(poolName);
          lifecycle("pool", "failed", { connectionId: pool.connectionId, profile: pool.profile }, { reason: "unavailable", write: log });
        }
      }
      for (const r of store.list()) {
        if (sameKey(r.pool, pool) && r.phase === "claimed" && (r.claimedAt ?? 0) <= Date.now() - claimedGraceMs) {
          await store.retire(r.id);
        }
      }
    }

    // Reservations of profiles that no longer have a warm pool, and expired unbound checkouts.
    for (const r of store.list()) {
      const orphaned = r.pool !== null && !pools.has(JSON.stringify([r.pool.connectionId, r.pool.profile]));
      const stale = r.pool === null && r.created <= Date.now() - unboundTtlMs;
      const claimedLong = r.phase === "claimed" && (r.claimedAt ?? 0) <= Date.now() - claimedGraceMs;
      if ((orphaned && r.phase === "ready") || (stale && r.phase === "ready") || claimedLong) await store.retire(r.id);
    }
    if (draft && draft.at > Date.now() - draftTtlMs &&
        !store.list().some((r) => sameTarget(r, draft!) && ["ready", "preparing"].includes(r.phase))) {
      await prepareOnce(draft, null);
    }
  }

  let due = Infinity;
  let scheduledPass = false;
  let rerun = false;
  let credentialTimer: ReturnType<typeof setInterval> | undefined;
  function schedule(delay = options.intervalMs ?? 5_000) {
    if (stopped) return;
    if (scheduledPass) {
      if (delay === 0) rerun = true;
      return;
    }
    // Never postpone an earlier pass, such as one requested by a draft.
    if (Date.now() + delay >= due) return;
    clearTimeout(timer);
    due = Date.now() + delay;
    timer = setTimeout(() => {
      due = Infinity;
      scheduledPass = true;
      running = running.then(reconcile).catch(() => {
        console.error("Kubernetes Sandbox could not reconcile prepared checkouts and warm pods.");
      }).finally(() => {
        scheduledPass = false;
        const delay = rerun ? 0 : undefined;
        rerun = false;
        schedule(delay);
      });
    }, delay);
    timer.unref?.();
  }

  return {
    async start() {
      await store.load();
      await loadTargets();
      schedule(0);
      // Keep the credential mirror current for every sandbox, with or without warm pools.
      // Skip a tick while the previous sync is still running, for example on a hung volume.
      let syncing = false;
      const sync = () => {
        if (syncing) return;
        syncing = true;
        void (options.syncCredentials ?? syncCredentialMirror)().catch(() => undefined).finally(() => { syncing = false; });
      };
      sync();
      credentialTimer = setInterval(sync, options.credentialIntervalMs ?? 5_000);
      credentialTimer.unref?.();
    },
    // New workspace draft: project, base branch and the selected Execution.
    draft: (projectId: string, repo: string, ref: string, execution: Execution) => use(projectId, repo, ref, execution, true),
    preparations(): WarmPreparation[] {
      if (stopped) return [];
      return store.list().flatMap((reservation): WarmPreparation[] => {
        const { id, pool, phase, submodules } = reservation;
        if (!pool) return [];
        const status = phase === "preparing" ? (submodules ? "submodules" : "checkout")
          : phase === "ready" && eligibility.get(id) === true && !podStates.has(id) ? "waiting" : undefined;
        return status ? [{ reservationId: id, ...pool, status }] : [];
      });
    },
    // A created workspace keeps its target warm for its profile.
    created: (projectId: string, repo: string, ref: string, execution: Execution) => use(projectId, repo, ref, execution, false),
    launch(connectionId: string, profile: string, workspaceId: string, gitDir: string, outcome: WarmOutcome) {
      const pool = { connectionId, profile };
      const dynamic = sizing.get(JSON.stringify([connectionId, profile]));
      const now = Date.now();
      if (!dynamic || !targets.some((target) => sameKey(target.pool, pool) && target.repo === dirname(gitDir)
        && target.lastUsed > now - targetTtlMs)) return;
      if (dynamic.estimator.launch(workspaceId, outcome, now) && (outcome === "hit" || outcome === "empty")) schedule(0);
    },
    // Which pool the worktree manager should prefer for this project and base.
    preference(repo: string, ref: string): PoolKey | null | undefined {
      const created = creating.get(JSON.stringify([repo, ref]));
      if (created && created.at > Date.now() - 60_000) return created.pool;
      return draft && draft.at > Date.now() - draftTtlMs && sameTarget(draft, { repo, ref }) ? draft.pool : undefined;
    },
    reconcileNow: () => (running = running.then(reconcile).catch(() => {
      console.error("Kubernetes Sandbox could not reconcile prepared checkouts and warm pods.");
    })),
    async stop() {
      stopped = true;
      clearTimeout(timer);
      clearInterval(credentialTimer);
      fetcher?.stop();
      await Promise.all([running, preparation]);
    },
  };
}

export type WarmPlanner = ReturnType<typeof createWarmPlanner>;
export type { Reservation };
