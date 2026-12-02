import { randomUUID } from "node:crypto";
import { KubernetesError } from "./kubernetes.mjs";
import { buildPod, sameGitAdmin, label } from "./pod.mjs";
import { parseSshFiles, sshMounts } from "./ssh.mjs";
import { absolutePath, pathsOverlap, podProfileRevision, profileRevision } from "./policy.mjs";

// Every warm pod is built for one prepared checkout reserved on the Paseo daemon, with the same
// exact worktree and Git mounts a cold launch of that checkout would get. A launch claims the pod
// whose mounts match its paths; anything else starts cold.
export const reservationId = /^[0-9a-f]{32}$/;
const inventoryTtlMs = 30_000;

// Create a pod with its pod-private session slot. A rejected create leaves no pod
// that could write to the slot, so the empty slot is released.
export async function createWithSlot(kube, storage, pod) {
  const { name } = pod.metadata;
  try {
    await storage.prepareSlot(name);
    return await kube.createPod(pod);
  } catch (error) {
    if (error instanceof KubernetesError && [400, 403, 422].includes(error.status)) {
      await storage.retire(name);
    }
    throw error;
  } finally {
    storage.created(name);
  }
}

// A warm pod is an optimization. If a claim fails, the caller starts a cold pod, unless the
// claim landed before the error, in which case the claimed pod is kept.
export async function claimOrCold(pool, principal, profileName, workspace, paths, log = console.error, credentialRevision) {
  try {
    return await pool.claim(principal, profileName, workspace, paths, credentialRevision);
  } catch (error) {
    log("Warm claim failed; starting a cold sandbox.", error.message);
    return pool.assigned(principal, workspace);
  }
}

// Warm pods whose claim landed after the controller had already started the workspace's own
// cold pod, for example when the claim's request timed out on the client. They are never used.
export function strandedClaims(pods) {
  const names = new Set(pods.map(({ metadata }) => metadata.name));
  return pods.filter(({ metadata }) => {
    const assignment = metadata.labels?.[label.assignment];
    return assignment && metadata.labels?.[label.pool] && metadata.name !== assignment &&
      names.has(assignment) && !metadata.deletionTimestamp;
  });
}

// Bumped when buildPod's output changes for the same profile, so unclaimed warm pods built by an
// older controller are replaced instead of claimed. Assigned pods are never affected.
const podShape = "git-protection-2";

export function podReady(pod) {
  return !pod.metadata.deletionTimestamp &&
    pod.status?.conditions?.some(({ type, status }) => type === "Ready" && status === "True");
}

const live = (pod) => !pod.metadata.deletionTimestamp && !["Failed", "Succeeded"].includes(pod.status?.phase);

export function parseReservations(input, warmPoolCount) {
  if (!Array.isArray(input) || input.length > 2 * warmPoolCount + 8) throw new Error("Invalid warm pool reservations.");
  const seen = new Set();
  let unclaimed = 0;
  const reservations = input.map((entry) => {
    const { id, root, gitDir, claimed } = entry ?? {};
    if (!reservationId.test(id ?? "") || seen.has(id) || !absolutePath(root) || typeof claimed !== "boolean" ||
        (gitDir !== undefined && (!absolutePath(gitDir) || !gitDir.endsWith("/.git") || pathsOverlap(root, gitDir)))) {
      throw new Error("Invalid warm pool reservation.");
    }
    seen.add(id);
    if (!claimed) unclaimed++;
    // A reserved checkout's admin directory is parked under its id until the claim moves it into worktrees/.
    const git = gitDir ? { layout: "linked", admin: id, parked: true } : { layout: "none" };
    return { id, root, ...(gitDir && { gitDir }), git, claimed };
  });
  if (unclaimed > warmPoolCount) throw new Error("More unclaimed reservations than the profile's warmPoolCount.");
  const roots = reservations.map(({ root }) => root);
  if (new Set(roots).size !== roots.length) throw new Error("Warm pool reservations must use distinct checkouts.");
  return reservations;
}

export function createWarmPool({ kube, owner, selector, owns, storage, effectiveMounts = () => [] }) {
  const inventory = new Map();
  const startupGrace = Date.now() + inventoryTtlMs;
  const operations = new Map();
  const key = (principal, profile) => JSON.stringify([principal, profile]);
  const list = (principal, filter) => kube.listPods(`${selector},${label.principal}=${principal},${filter}`);
  const conflict = (error) => error instanceof KubernetesError && [404, 409].includes(error.status);

  async function locked(principal, profile, operation) {
    const id = key(principal, profile);
    const previous = operations.get(id);
    let unlock;
    const current = new Promise((resolve) => { unlock = resolve; });
    operations.set(id, current);
    await previous;
    try {
      return await operation();
    } finally {
      if (operations.get(id) === current) operations.delete(id);
      unlock();
    }
  }

  async function assigned(principal, workspace) {
    for await (const pod of list(principal, `${label.assignment}=${workspace}`)) {
      if (owns(pod, principal)) return pod;
    }
    return null;
  }

  async function removeStandby(pod) {
    try { await kube.deletePod(pod, true); }
    catch (error) { if (!conflict(error)) throw error; }
  }

  // Pods are replaced when the profile, its selected optional mounts or provider files change.
  function desiredRevision(current, principal, profileName, credentialRevision) {
    // A launch that carries the plugin's current provider revision only takes a warm pod built
    // for it, so credentials that changed after the last publish never reach a claimed pod.
    const base = credentialRevision === undefined ? current.revision
      : profileRevision([podProfileRevision(current.profile), credentialRevision]);
    return profileRevision([base, effectiveMounts(principal, profileName), podShape]);
  }

  // A launch matches a warm pod only for the same checkout and Git metadata, including its admin
  // directory, and the same SSH files.
  const matches = (pod, { root, gitDir, git }, sshFiles) =>
    pod.metadata.annotations?.["paseo.dev/ssh-files"] === sshFiles &&
    pod.metadata.annotations?.["paseo.dev/worktree"] === root &&
    pod.metadata.annotations?.["paseo.dev/repository"] === (gitDir ?? "") &&
    pod.metadata.annotations?.["paseo.dev/git-layout"] === (git?.layout ?? "") &&
    (git?.layout !== "linked" || sameGitAdmin(pod.metadata.annotations?.["paseo.dev/git-admin"], `worktrees/${git.admin}`));

  async function reconcile(principal, profileName) {
    const current = inventory.get(key(principal, profileName));
    if (!current) return;
    const valid = current.validUntil > Date.now();
    const revision = desiredRevision(current, principal, profileName);
    const pending = new Map(valid ? current.reservations.map((entry) => [entry.id, entry]) : []);
    const states = new Map();
    for await (const pod of list(principal, `${label.pool}=${profileName}`)) {
      if (!owns(pod, principal) || pod.metadata.deletionTimestamp) continue;
      const id = pod.metadata.labels?.[label.reservation];
      const reservation = pending.get(id);
      if (pod.metadata.labels?.[label.assignment]) {
        // An assigned pod belongs to its workspace; its reservation is consumed.
        if (reservation) states.set(id, "assigned");
        pending.delete(id);
        continue;
      }
      if (reservation && live(pod) && matches(pod, reservation, sshMounts(current.profile, current.ssh).join(",")) &&
          pod.metadata.annotations?.["paseo.dev/pool-revision"] === revision) {
        states.set(id, podReady(pod) ? "ready" : "starting");
        pending.delete(id);
      } else {
        await removeStandby(pod);
      }
    }
    current.states = states;
    if (!valid) return;
    for (const reservation of pending.values()) {
      // A claimed checkout whose pod is gone starts cold at launch.
      if (reservation.claimed) continue;
      const pod = buildPod(`sbx-${randomUUID().replaceAll("-", "")}`, principal, profileName, current.profile,
        { ...reservation, ssh: current.ssh }, owner, undefined, effectiveMounts(principal, profileName));
      pod.metadata.labels[label.pool] = profileName;
      pod.metadata.labels[label.reservation] = reservation.id;
      pod.metadata.annotations["paseo.dev/pool-revision"] = revision;
      await createWithSlot(kube, storage, pod);
      states.set(reservation.id, "starting");
    }
  }

  return {
    assigned,
    withProfile: locked,
    async publish(principal, profileName, profile, input, credentialRevision, ssh) {
      return locked(principal, profileName, async () => {
        const id = key(principal, profileName);
        let reservations;
        let sshFiles;
        try {
          if (!/^[a-f0-9]{64}$/.test(credentialRevision ?? "")) throw new Error("Invalid provider revision.");
          reservations = parseReservations(input, profile.warmPoolCount);
          sshFiles = parseSshFiles(ssh);
          // Validate every checkout against the profile's volumes before creating any pod.
          for (const reservation of reservations) {
            buildPod("sbx-validate", principal, profileName, profile, { ...reservation, ssh: sshFiles }, owner);
          }
        } catch (error) {
          // An invalid inventory stops claims and retires this profile's unassigned pods.
          inventory.set(id, { reservations: [], validUntil: 0, principal, profileName, profile, states: new Map() });
          throw error;
        }
        {
          const previous = inventory.get(id);
          inventory.set(id, {
            reservations, profile, principal, profileName, ssh: sshFiles, states: previous?.states ?? new Map(),
            revision: profileRevision([podProfileRevision(profile), credentialRevision]),
            validUntil: Date.now() + inventoryTtlMs,
          });
          // A Kubernetes failure (quota, admission) keeps the valid inventory and the pods already created.
          await reconcile(principal, profileName);
          const { states } = inventory.get(id);
          return reservations.map(({ id: reservation }) => ({ id: reservation, state: states.get(reservation) ?? "absent" }));
        }
      });
    },
    async tick() {
      if (Date.now() > startupGrace) {
        for await (const pod of kube.listPods(`${selector},${label.pool},!${label.assignment}`)) {
          const principal = pod.metadata.labels?.[label.principal];
          const profileName = pod.metadata.labels?.[label.pool];
          if (profileName && !pod.metadata.deletionTimestamp && owns(pod, principal)) {
            await locked(principal, profileName, async () => {
              if (!inventory.has(key(principal, profileName))) await removeStandby(pod);
            });
          }
        }
      }
      for (const { principal, profileName } of inventory.values()) {
        await locked(principal, profileName, () => reconcile(principal, profileName));
      }
    },
    // Assigns the warm pod reserved for exactly these paths, once, keeping its UID.
    async claim(principal, profileName, workspace, paths, credentialRevision) {
      return locked(principal, profileName, async () => {
        const existing = await assigned(principal, workspace);
        if (existing) return existing;
        const current = inventory.get(key(principal, profileName));
        if (!current || current.validUntil <= Date.now()) return null;
        const revision = desiredRevision(current, principal, profileName, credentialRevision);
        for await (const pod of list(principal, `${label.pool}=${profileName},!${label.assignment}`)) {
          if (!owns(pod, principal) || !live(pod) || !matches(pod, paths, sshMounts(current.profile, paths.ssh).join(",")) ||
              !current.reservations.some(({ id }) => id === pod.metadata.labels?.[label.reservation]) ||
              pod.metadata.annotations?.["paseo.dev/pool-revision"] !== revision) continue;
          try {
            return await kube.claimPod(pod, { [label.assignment]: workspace });
          } catch (error) {
            if (!conflict(error)) throw error;
          }
        }
        return null;
      });
    },
  };
}
