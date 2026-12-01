import { randomUUID } from "node:crypto";
import { KubernetesError } from "./kubernetes.mjs";
import { buildPod, label } from "./pod.mjs";
import { podProfileRevision, profileRevision } from "./policy.mjs";
import { trustedProjectMounts } from "./project-mounts.mjs";

export class ProjectAccessError extends Error {}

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

export function podReady(pod) {
  return !pod.metadata.deletionTimestamp &&
    pod.status?.conditions?.some(({ type, status }) => type === "Ready" && status === "True");
}

export function createWarmPool({ kube, owner, selector, owns, storage, effectiveMounts = () => [] }) {
  const inventory = new Map();
  const startupGrace = Date.now() + 30_000;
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

  function desiredRevision(current, mounts) {
    return mounts.length ? profileRevision([current.revision, mounts]) : current.revision;
  }

  async function reconcile(principal, profileName) {
    const current = inventory.get(key(principal, profileName));
    if (!current) return;
    const { profile } = current;
    const optional = effectiveMounts(principal, profileName);
    const revision = desiredRevision(current, optional);
    let count = 0;
    for await (const pod of list(principal, `${label.pool}=${profileName},!${label.assignment}`)) {
      if (!owns(pod, principal) || pod.metadata.deletionTimestamp) continue;
      const live = !["Failed", "Succeeded"].includes(pod.status?.phase);
      if (current.validUntil > Date.now() && live &&
          pod.metadata.annotations?.["paseo.dev/pool-revision"] === revision &&
          count < profile.warmPoolCount) {
        count++;
      } else {
        await removeStandby(pod);
      }
    }
    if (current.validUntil <= Date.now()) return;
    for (; count < profile.warmPoolCount; count++) {
      const name = `sbx-${randomUUID().replaceAll("-", "")}`;
      const pod = buildPod(name, principal, profileName, profile, { root: "/" }, owner, current.mounts, optional);
      pod.metadata.labels[label.pool] = profileName;
      pod.metadata.annotations["paseo.dev/pool-revision"] = revision;
      await createWithSlot(kube, storage, pod);
    }
  }

  return {
    assigned,
    withProfile: locked,
    async publish(principal, profileName, profile, projects, credentialRevision) {
      return locked(principal, profileName, async () => {
        const id = key(principal, profileName);
        try {
          if (!/^[a-f0-9]{64}$/.test(credentialRevision ?? "")) throw new Error("Invalid provider revision.");
          const mounts = trustedProjectMounts(profile, projects);
          const ids = projects.map(({ root, revision }) => [root, revision]).sort();
          const revision = profileRevision([podProfileRevision(profile), mounts, ids, credentialRevision]);
          inventory.set(id, { mounts, revision, validUntil: Date.now() + 30_000, principal, profileName, profile });
          return desiredRevision(inventory.get(id), effectiveMounts(principal, profileName));
        } catch (error) {
          inventory.set(id, { validUntil: 0, principal, profileName, profile });
          throw error;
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
    async claim(principal, profileName, workspace, requested, revision) {
      return locked(principal, profileName, async () => {
        const existing = await assigned(principal, workspace);
        if (existing) return existing;
        const current = inventory.get(key(principal, profileName));
        if (!current || current.validUntil <= Date.now() || desiredRevision(current, effectiveMounts(principal, profileName)) !== revision) {
          throw new ProjectAccessError("The trusted project inventory changed or expired. Retry the launch to refresh it.");
        }
        const annotations = requested.metadata.annotations;
        const root = annotations["paseo.dev/worktree"];
        const gitDir = annotations["paseo.dev/repository"];
        const covers = (path) => current.mounts.some(({ mountPath }) =>
          path === mountPath || path.startsWith(mountPath + "/"));
        if (!covers(root) || (gitDir && !covers(gitDir))) {
          throw new ProjectAccessError("The workspace or its linked Git directory is outside the trusted project inventory.");
        }
        for await (const pod of list(principal, `${label.pool}=${profileName},!${label.assignment}`)) {
          if (!owns(pod, principal) || !podReady(pod) || current.validUntil <= Date.now() ||
              pod.metadata.annotations?.["paseo.dev/pool-revision"] !== revision) continue;
          try {
            return await kube.claimPod(pod, { [label.assignment]: workspace }, annotations);
          } catch (error) {
            if (!conflict(error)) throw error;
          }
        }
        return null;
      });
    },
  };
}
