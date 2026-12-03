import { randomUUID } from "node:crypto";
import { KubernetesError } from "./kubernetes.mjs";
import { buildPod, label, parseSubmodules, sameGitAdmin, submoduleAnnotation } from "./pod.mjs";
import { parseSshFiles, sshMounts } from "./ssh.mjs";
import { absolutePath, pathsOverlap, podProfileRevision, profileRevision, sandboxPodRevision } from "./policy.mjs";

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
// claim landed before the error, in which case the claimed pod is kept. `onCold` receives why no
// warm pod was used.
export async function claimOrCold(pool, principal, profileName, workspace, paths, log = console.error, credentialRevision,
  onCold = () => {}) {
  try {
    return await pool.claim(principal, profileName, workspace, paths, credentialRevision, onCold);
  } catch (error) {
    log("Warm claim failed; starting a cold sandbox.", error.message);
    const pod = await pool.assigned(principal, workspace);
    if (!pod) {
      error.logSkipped?.();
      const summary = `the warm claim failed (${String(error.message).slice(0, 200)})`;
      pool.reportCold?.(principal, profileName, workspace, summary);
      onCold(summary);
    }
    return pod;
  }
}

// Why warm pods are discarded or skipped. Each is logged as one JSON line and recorded as a
// Kubernetes Event, with only what the pod's labels and annotations already show.
export const discardReasons = [
  "reservation-gone", "inventory-expired", "inventory-invalid", "no-inventory-after-restart", "pod-not-live",
  "checkout-mismatch", "revision-mismatch", "idle-timeout", "stranded-claim", "deleted-by-request", "pod-failed", "profile-changed", "controller-updated",
];
const reasonText = {
  "reservation-gone": "its checkout is no longer reserved on the Paseo daemon",
  "inventory-expired": "the Paseo daemon has not refreshed its warm pool recently",
  "inventory-invalid": "the Paseo daemon published an invalid warm pool",
  "no-inventory-after-restart": "the Paseo daemon has not published a warm pool since the controller started",
  "pod-not-live": "the pod is not running",
  "checkout-mismatch": "it was built for another checkout",
  "revision-mismatch": "it was built from older settings",
  "idle-timeout": "it was idle for the profile's idle time",
  "stranded-claim": "its claim landed after the workspace's own pod had started",
  "deleted-by-request": "Paseo asked to stop it",
  "pod-failed": "the pod failed",
  "profile-changed": "its profile changed; the next launch starts it with the new settings",
  "controller-updated": "it was built by an older sandbox controller release",
};
export function describeDiscard({ reason, detail }) {
  return `${reasonText[reason] ?? reason}${detail ? ` (${detail})` : ""}`;
}

// One structured record per discarded or skipped pod.
export function discardRecord(pod, reason, detail, action = "discarded") {
  const { labels = {}, name } = pod.metadata;
  return {
    msg: action === "discarded" ? "warm pod discarded" : action === "skipped" ? "warm pod skipped"
      : action === "failed" ? "sandbox failed" : "sandbox deleted",
    action, pod: name, profile: labels[label.pool] ?? pod.metadata.annotations?.["paseo.dev/profile"],
    principal: labels[label.principal], reservation: labels[label.reservation], reason, ...(detail && { detail }),
  };
}

export function createReporter({ log = console.log, event = async () => {} } = {}) {
  return {
    // A pod discarded, skipped by a claim, or deleted by the controller.
    pod(pod, reason, detail, action = "discarded") {
      log(JSON.stringify(discardRecord(pod, reason, detail, action)));
      // A launch's skipped candidates are only logged; its cold start is recorded once, on the controller.
      if (action === "skipped") return;
      // A failed sandbox is a Warning; the replacement, if any, follows as a normal delete and launch.
      if (action === "failed") {
        event(pod, "SandboxFailed", `Failed: ${detail}. Reason: ${reason}.`, "Warning")
          .catch((error) => log(JSON.stringify({ msg: "could not record event", error: error.message })));
        return;
      }
      event(pod, action === "discarded" ? "WarmPodDiscarded" : "SandboxDeleted",
        `Deleted: ${describeDiscard({ reason, detail })}. Reason: ${reason}.`).catch((error) => log(JSON.stringify({ msg: "could not record event", error: error.message })));
    },
    // A launch that started cold although the profile has a warm pool.
    cold(principal, profile, workspace, summary) {
      log(JSON.stringify({ msg: `cold start: ${summary}`, action: "cold-start", principal, profile, workspace, summary }));
      event(null, "ColdStart", `Workspace ${workspace} (profile ${profile}) started cold: ${summary}.`)
        .catch((error) => log(JSON.stringify({ msg: "could not record event", error: error.message })));
    },
  };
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
const revision = sandboxPodRevision();
const podShape = revision ? `git-protection-2:${revision}` : "git-protection-2";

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
    const { id, root, gitDir, claimed, submodules } = entry ?? {};
    if (!reservationId.test(id ?? "") || seen.has(id) || !absolutePath(root) || typeof claimed !== "boolean" ||
        (gitDir !== undefined && (!absolutePath(gitDir) || !gitDir.endsWith("/.git") || pathsOverlap(root, gitDir)))) {
      throw new Error("Invalid warm pool reservation.");
    }
    seen.add(id);
    if (!claimed) unclaimed++;
    // A reserved checkout's admin directory is parked under its id until the claim moves it into worktrees/.
    const git = gitDir ? { layout: "linked", admin: id, parked: true, ...(submodules?.length && { submodules: parseSubmodules(submodules) }) }
      : { layout: "none" };
    return { id, root, ...(gitDir && { gitDir }), git, claimed };
  });
  if (unclaimed > warmPoolCount) throw new Error("More unclaimed reservations than the profile's warmPoolCount.");
  const roots = reservations.map(({ root }) => root);
  if (new Set(roots).size !== roots.length) throw new Error("Warm pool reservations must use distinct checkouts.");
  return reservations;
}

// Short digests of what a warm pod was built from, one annotation each, so a replaced pod can say
// which one changed. They are digests of digests: no settings, paths or credentials.
const component = { profile: "paseo.dev/rev-profile", credentials: "paseo.dev/rev-credentials", mounts: "paseo.dev/rev-mounts", shape: "paseo.dev/rev-shape" };
const componentName = { profile: "profile", credentials: "credentials/provider files", mounts: "optional mounts", shape: "pod shape" };
const olderController = "built by an older controller";
const digest = (value) => profileRevision([value]).slice(0, 16);

export function createWarmPool({ kube, owner, selector, owns, storage, effectiveMounts = () => [], report = createReporter() }) {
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

  // Returns whether this call deleted the pod; one already gone (404) or changed (409) is not reported.
  async function removeStandby(pod, reason, detail) {
    try {
      if (await kube.deletePod(pod, true) === null) return false;
      report.pod(pod, reason, detail);
      return true;
    } catch (error) {
      if (!conflict(error)) throw error;
      return false;
    }
  }

  function components(current, principal, profileName, credentialRevision) {
    const credentials = credentialRevision ?? current.credentialRevision;
    return {
      profile: digest(podProfileRevision(current.profile)), credentials: digest(credentials ?? ""),
      mounts: digest(JSON.stringify(effectiveMounts(principal, profileName))), shape: podShape,
    };
  }

  // Why a pod doesn't fit a launch or reservation, or undefined when it does.
  function mismatch(pod, current, reservation, revision, wanted, sshFiles) {
    if (!live(pod)) {
      return { reason: "pod-not-live",
        detail: pod.metadata.deletionTimestamp ? "deleting" : [pod.status?.phase, pod.status?.reason].filter(Boolean).join("/") };
    }
    const fields = checkoutMismatch(pod, reservation, sshFiles);
    if (fields.length) return { reason: "checkout-mismatch", detail: fields.join(", ") };
    if (pod.metadata.annotations?.["paseo.dev/pool-revision"] !== revision) {
      const annotations = pod.metadata.annotations ?? {};
      const changed = Object.keys(component).filter((key) => annotations[component[key]] !== wanted[key]);
      const known = Object.values(component).every((key) => key in annotations);
      return { reason: "revision-mismatch",
        detail: known && changed.length ? `${changed.map((key) => componentName[key]).join(", ")} changed` : olderController };
    }
    return undefined;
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
  // directory, and the same SSH files. Returns the fields that differ.
  const checkoutMismatch = (pod, { root, gitDir, git }, sshFiles) => {
    const annotations = pod.metadata.annotations ?? {};
    return [
      annotations["paseo.dev/worktree"] !== root && "worktree",
      annotations["paseo.dev/repository"] !== (gitDir ?? "") && "repository",
      annotations["paseo.dev/git-layout"] !== (git?.layout ?? "") && "git-layout",
      git?.layout === "linked" && !sameGitAdmin(annotations["paseo.dev/git-admin"], `worktrees/${git.admin}`) && "git-admin",
      annotations["paseo.dev/ssh-files"] !== sshFiles && "ssh-files",
      annotations["paseo.dev/git-submodules"] !== submoduleAnnotation(parseSubmodules(git?.submodules)) && "git-submodules",
    ].filter(Boolean);
  };

  async function reconcile(principal, profileName) {
    const current = inventory.get(key(principal, profileName));
    if (!current) return;
    const valid = current.validUntil > Date.now();
    const revision = desiredRevision(current, principal, profileName);
    const wanted = components(current, principal, profileName);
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
      const problem = current.invalid ? { reason: "inventory-invalid", detail: current.invalid }
        : !valid ? { reason: "inventory-expired" }
        : !reservation ? { reason: "reservation-gone" }
        : mismatch(pod, current, reservation, revision, wanted, sshMounts(current.profile, current.ssh).join(","));
      if (!problem) {
        states.set(id, podReady(pod) ? "ready" : "starting");
        pending.delete(id);
      } else {
        // A reservation whose pod was discarded is reported as replaced once its new pod exists.
        if (await removeStandby(pod, problem.reason, problem.detail) && reservation) current.discarded.set(id, problem);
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
      for (const [key, annotation] of Object.entries(component)) pod.metadata.annotations[annotation] = wanted[key];
      await createWithSlot(kube, storage, pod);
      states.set(reservation.id, "starting");
      if (current.discarded.has(reservation.id)) {
        current.replaced.set(reservation.id, current.discarded.get(reservation.id));
        current.discarded.delete(reservation.id);
      }
    }
  }

  return {
    assigned,
    withProfile: locked,
    reportCold: (principal, profileName, workspace, summary) => report.cold(principal, profileName, workspace, summary),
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
          inventory.set(id, { reservations: [], validUntil: 0, principal, profileName, profile, states: new Map(),
            replaced: new Map(), discarded: new Map(), invalid: String(error.message).slice(0, 200) });
          await reconcile(principal, profileName).catch(() => undefined);
          throw error;
        }
        {
          const previous = inventory.get(id);
          inventory.set(id, {
            reservations, profile, principal, profileName, ssh: sshFiles, states: previous?.states ?? new Map(), credentialRevision,
            revision: profileRevision([podProfileRevision(profile), credentialRevision]),
            validUntil: Date.now() + inventoryTtlMs,
            // Kept across publishes until reported: the tick also discards and replaces pods.
            replaced: previous?.replaced ?? new Map(), discarded: previous?.discarded ?? new Map(),
          });
          // A Kubernetes failure (quota, admission) keeps the valid inventory and the pods already created.
          await reconcile(principal, profileName);
          const { states, replaced, discarded } = inventory.get(id);
          // A reservation whose pod was replaced says why, once, for the daemon's log.
          const result = reservations.map(({ id: reservation }) => ({
            id: reservation, state: states.get(reservation) ?? "absent",
            ...(replaced.has(reservation) && { replaced: replaced.get(reservation) }),
          }));
          const published = new Set(reservations.map(({ id: reservation }) => reservation));
          for (const map of [replaced, discarded]) for (const reservation of [...map.keys()]) {
            if (!published.has(reservation) || map === replaced) map.delete(reservation);
          }
          return result;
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
              if (!inventory.has(key(principal, profileName))) await removeStandby(pod, "no-inventory-after-restart");
            });
          }
        }
      }
      for (const { principal, profileName } of inventory.values()) {
        await locked(principal, profileName, () => reconcile(principal, profileName));
      }
    },
    // Assigns the warm pod reserved for exactly these paths, once, keeping its UID.
    // `onCold` receives a one-line summary of why no warm pod was claimed.
    async claim(principal, profileName, workspace, paths, credentialRevision, onCold = () => {}) {
      return locked(principal, profileName, async () => {
        const existing = await assigned(principal, workspace);
        if (existing) return existing;
        // Candidates are logged only if the launch ends up cold (or the claim fails).
        const skipped = [];
        const logSkipped = () => { for (const { pod, reason, detail } of skipped) report.pod(pod, reason, detail, "skipped"); };
        const cold = (summary) => {
          logSkipped();
          report.cold(principal, profileName, workspace, summary);
          onCold(summary);
          return null;
        };
        const current = inventory.get(key(principal, profileName));
        if (!current) return cold(describeDiscard({ reason: "no-inventory-after-restart" }));
        if (current.invalid) return cold(describeDiscard({ reason: "inventory-invalid", detail: current.invalid }));
        if (current.validUntil <= Date.now()) return cold(describeDiscard({ reason: "inventory-expired" }));
        const revision = desiredRevision(current, principal, profileName, credentialRevision);
        const wanted = components(current, principal, profileName, credentialRevision);
        let own;
        try {
          for await (const pod of list(principal, `${label.pool}=${profileName},!${label.assignment}`)) {
            if (!owns(pod, principal)) continue;
            const sshFiles = sshMounts(current.profile, paths.ssh).join(",");
            // Built for this checkout, whatever its SSH files and submodule mounts.
            const forThisCheckout = checkoutMismatch(pod, paths, sshFiles).every((field) => field === "ssh-files" || field === "git-submodules");
            const problem = !current.reservations.some(({ id }) => id === pod.metadata.labels?.[label.reservation])
              ? { reason: "reservation-gone" } : mismatch(pod, current, paths, revision, wanted, sshFiles);
            if (problem) {
              skipped.push({ pod, ...problem });
              if (forThisCheckout) own ??= problem;
              continue;
            }
            try {
              return await kube.claimPod(pod, { [label.assignment]: workspace });
            } catch (error) {
              if (!conflict(error)) throw error;
              own = { reason: "claimed-concurrently" };
            }
          }
        } catch (error) {
          // A failed claim may still have landed (a timed-out PATCH): the caller logs the skipped
          // candidates only if it then starts cold.
          error.logSkipped = logSkipped;
          throw error;
        }
        // The pod built for this checkout explains the miss; without one, the checkout had no warm pod.
        if (!own) return cold(skipped.length ? "no warm pod was built for this checkout" : "no warm pod was available for this profile");
        return cold(own.reason === "claimed-concurrently" ? "another launch claimed the warm pod"
          : own.reason === "checkout-mismatch" ? `the warm pod was built with other ${own.detail.split(", ").map((field) =>
            field === "ssh-files" ? "SSH files" : "submodule mounts").join(" and ")}`
          : own.reason === "revision-mismatch" ? `the warm pod was ${own.detail === olderController ? olderController : `built before its ${own.detail}`}`
          : describeDiscard(own));
      });
    },
  };
}
