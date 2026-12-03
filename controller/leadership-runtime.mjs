import { createLeaseLeadership } from "./lease.mjs";

const candidateKey = "paseo.dev/leadership-candidate";
const podNameKey = "paseo.dev/holder-pod";
const workspacesKey = "paseo.dev/active-workspaces";
const drainLabel = "paseo.dev/controller-lease";

function candidateOf(record, now) {
  const value = record?.metadata.annotations?.[candidateKey];
  if (!value) return undefined;
  const candidate = JSON.parse(value);
  return candidate.expiresAt > now ? candidate : undefined;
}

async function replicaSet(kube, pod) {
  const owner = pod?.metadata.ownerReferences?.find(({ controller, kind }) => controller && kind === "ReplicaSet");
  if (!owner) return undefined;
  const set = await kube.getReplicaSet(owner.name);
  if (set?.metadata.uid !== owner.uid) return undefined;
  const deployment = set.metadata.ownerReferences?.find(({ controller, kind }) => controller && kind === "Deployment");
  const revision = Number(set.metadata.annotations?.["deployment.kubernetes.io/revision"]);
  return deployment && Number.isSafeInteger(revision) && revision > 0 ? { deployment: deployment.uid, revision } : undefined;
}

export function createLeadershipRuntime({
  kube, leaseName, identity, podName, enableDrainRecords = false, prepareToLead = async () => {},
  now = Date.now, leaseDurationMs = 15_000, tickMs = 2_000, offerDurationMs = 15_000,
}) {
  if (!kube || !leaseName || !identity || !podName) {
    throw new Error("Leadership requires Kubernetes access, a Lease name, and pod identity.");
  }
  let accepting = false;
  let shutdownRequested = false;
  let relinquished = false;
  let handoffCandidate;
  let timer;
  let pending;
  let stopResolve;
  const stopped = new Promise((resolve) => { stopResolve = resolve; });
  let started = false;
  let mutations = 0;
  let preparedEpoch;
  let identityVerified = false;
  let lastRenewal = -Infinity;
  let drainWorkspaces = new Set();
  let drainDirty = false;
  const activeExecs = new Map();
  const drainName = `paseo-drain-${identity}`;
  const drainSelector = `${drainLabel}=${leaseName}`;
  const leader = createLeaseLeadership({
    kube, name: leaseName, identity, now, durationMs: leaseDurationMs,
    holderAnnotations: { [podNameKey]: podName, [candidateKey]: null },
    canAcquire: (holder, record) => {
      if (holder) return holderGone(holder, record.metadata.annotations?.[podNameKey]);
      const candidate = candidateOf(record, now());
      return !candidate || candidate.uid === identity;
    },
  });

  // A terminating, unreachable, or unready Pod can still have a live process.
  async function holderGone(uid, name) {
    if (!name) return false;
    const pod = await kube.getPod(name);
    return pod?.metadata.uid !== uid || ["Failed", "Succeeded"].includes(pod.status?.phase);
  }

  function state() {
    return {
      accepting: accepting && !shutdownRequested && now() - lastRenewal < leaseDurationMs,
      relinquished,
      mutations,
    };
  }

  async function refreshDrainWorkspaces() {
    if (!enableDrainRecords) return;
    const names = new Set();
    for await (const record of kube.listLeases(drainSelector)) {
      const uid = record.spec?.holderIdentity;
      if (!uid) throw new Error("Controller workspace drain record has no holder.");
      if (uid === identity) continue;
      const podName = record.metadata.annotations?.[podNameKey];
      if (await holderGone(uid, podName)) continue;
      const workspaces = JSON.parse(record.metadata.annotations?.[workspacesKey]);
      if (!Array.isArray(workspaces) || !workspaces.every((name) => typeof name === "string")) {
        throw new Error("Invalid controller workspace drain record.");
      }
      for (const name of workspaces) names.add(name);
    }
    drainWorkspaces = names;
  }

  async function writeDrainRecord() {
    if (!enableDrainRecords) return;
    drainDirty = false;
    try {
      const existing = await kube.getLease(drainName);
      if (!activeExecs.size) {
        if (existing) await kube.deleteLease(drainName, existing);
        return;
      }
      const encoded = JSON.stringify([...activeExecs.keys()].sort());
      if (Buffer.byteLength(encoded) > 128 * 1024) throw new Error("Active workspace drain record exceeds 128 KiB.");
      const record = {
        apiVersion: "coordination.k8s.io/v1", kind: "Lease",
        metadata: {
          ...existing?.metadata,
          name: drainName,
          ownerReferences: [{ apiVersion: "v1", kind: "Pod", name: podName, uid: identity }],
          labels: { [drainLabel]: leaseName },
          annotations: { [podNameKey]: podName, [workspacesKey]: encoded },
        },
        spec: { holderIdentity: identity },
      };
      if (existing) await kube.replaceLease(drainName, record);
      else await kube.createLease(record);
    } catch (error) {
      drainDirty = true;
      throw error;
    }
  }

  async function candidateRestartCount(oldName, oldUID, nextName, nextUID) {
    if (!oldName || !nextName || oldUID === nextUID) return undefined;
    const [old, next] = await Promise.all([kube.getPod(oldName), kube.getPod(nextName)]);
    const container = next?.status?.containerStatuses?.[0];
    if (old?.metadata.uid !== oldUID || next?.metadata.uid !== nextUID || next.metadata.deletionTimestamp || !container?.state?.running) return undefined;
    const [previous, replacement] = await Promise.all([replicaSet(kube, old), replicaSet(kube, next)]);
    if (previous && replacement && previous.deployment === replacement.deployment && replacement.revision > previous.revision) {
      return container.restartCount;
    }
  }

  async function requestHandoff(record) {
    const holder = record?.spec?.holderIdentity;
    if (!holder || candidateOf(record, now())) return;
    const restartCount = await candidateRestartCount(record.metadata.annotations?.[podNameKey], holder, podName, identity);
    if (restartCount === undefined || shutdownRequested) return;
    const candidate = { uid: identity, name: podName, restartCount, expiresAt: now() + offerDurationMs };
    const metadata = { ...record.metadata, annotations: { ...record.metadata.annotations, [candidateKey]: JSON.stringify(candidate) } };
    try { await kube.replaceLease(leaseName, { ...record, metadata }); }
    catch (error) { if (error.status !== 409) throw error; }
  }

  async function yieldLeadership(candidate) {
    accepting = false;
    if (mutations) return;
    await writeDrainRecord();
    const offer = candidate ? JSON.stringify({ ...candidate, expiresAt: now() + offerDurationMs }) : null;
    relinquished = await leader.release({ [candidateKey]: offer });
    preparedEpoch = undefined;
  }

  async function step() {
    if (!identityVerified) {
      if (shutdownRequested) {
        relinquished = true;
        return;
      }
      const pod = await kube.getPod(podName);
      if (pod?.metadata.uid !== identity) {
        throw new Error("Downward API Pod name and UID must match this Pod in the Kubernetes API.");
      }
      identityVerified = true;
    }
    if (shutdownRequested && relinquished) {
      if (drainDirty) await writeDrainRecord();
      return;
    }
    if (shutdownRequested) {
      const { held } = await leader.contend({ acquire: false });
      if (held) await yieldLeadership();
      else if (leader.record()?.spec?.holderIdentity !== identity) relinquished = true;
      return;
    }
    const renewedAt = now();
    const { held, epoch } = await leader.contend();
    const record = leader.record();
    if (!held) {
      accepting = false;
      handoffCandidate = undefined;
      if (relinquished && drainDirty) await writeDrainRecord();
      await requestHandoff(record);
      return;
    }
    lastRenewal = renewedAt;
    const candidate = candidateOf(record, now()) ?? handoffCandidate;
    const restartCount = candidate && await candidateRestartCount(podName, identity, candidate.name, candidate.uid);
    handoffCandidate = restartCount !== undefined && restartCount === candidate?.restartCount ? candidate : undefined;
    if (shutdownRequested || handoffCandidate) {
      await yieldLeadership(shutdownRequested ? undefined : handoffCandidate);
      return;
    }
    if (preparedEpoch !== epoch) {
      await prepareToLead();
      preparedEpoch = epoch;
    }
    await refreshDrainWorkspaces();
    if (relinquished) {
      relinquished = false;
      drainDirty = false;
      const existing = await kube.getLease(drainName);
      if (existing) await kube.deleteLease(drainName, existing);
    }
    accepting = true;
  }

  function schedule(delay = tickMs) {
    clearTimeout(timer);
    if (pending) return;
    if (shutdownRequested && relinquished && !activeExecs.size && !drainDirty) {
      stopResolve();
      return;
    }
    if (!started) return;
    timer = setTimeout(run, delay).unref();
  }

  function run() {
    if (pending) return pending;
    pending = step().catch((error) => {
      accepting = false;
      console.error(`Leadership check for ${leaseName} failed.`, error.message);
    }).finally(() => {
      pending = undefined;
      schedule();
    });
    return pending;
  }

  async function enterMutation() {
    if (!state().accepting) return undefined;
    try {
      if (!await leader.assertCurrent()) {
        accepting = false;
        return undefined;
      }
    } catch (error) {
      accepting = false;
      console.error(`Could not confirm leadership for ${leaseName}.`, error.message);
      return undefined;
    }
    if (!state().accepting) return undefined;
    mutations += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      mutations -= 1;
      if (!accepting && !mutations) schedule(0);
    };
  }

  function execStarted(workspace) {
    activeExecs.set(workspace, (activeExecs.get(workspace) ?? 0) + 1);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const count = activeExecs.get(workspace) - 1;
      if (count) activeExecs.set(workspace, count);
      else activeExecs.delete(workspace);
      if (relinquished || !accepting) {
        drainDirty = true;
        schedule(0);
      }
    };
  }

  return {
    state, enterMutation, execStarted,
    workspaceDraining: (workspace) => drainWorkspaces.has(workspace),
    start() { started = true; return run(); },
    // Request shutdown synchronously. A failed API call or an in-flight mutation can delay Lease
    // release, but it does not stop the caller from draining its listener under its own deadline.
    stop() {
      shutdownRequested = true;
      accepting = false;
      clearTimeout(timer);
      void run();
      return stopped;
    },
  };
}
