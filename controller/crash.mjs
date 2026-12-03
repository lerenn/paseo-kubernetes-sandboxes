// Sandbox pods that died. Pods run with restartPolicy Never, so a pod whose phase is Failed or
// Succeeded, or one of whose containers terminated (OOMKilled, Error, or even Completed), never
// serves its workspace again. The controller replaces it, once: a replacement that dies the same
// way within the crash-loop window is kept, and launches report why instead of replacing it again.

export const crashLoopWindowMs = 10 * 60_000;
// How long a failure is reported to the daemon after it happened (GET), to explain a failed turn.
export const failureRetentionMs = 30 * 60_000;

// Why the pod can no longer run, or undefined while it can (or it is already being deleted).
export function podFailure(pod) {
  if (!pod || pod.metadata.deletionTimestamp) return undefined;
  const statuses = pod.status?.containerStatuses ?? [];
  const terminated = statuses.filter(({ state }) => state?.terminated);
  const phase = pod.status?.phase;
  // The kubelet records an eviction (or another pod-level failure) on the pod, then kills the
  // containers: the pod's reason explains it, not the containers' exit.
  if (phase === "Failed" && pod.status?.reason) {
    return { reason: pod.status.reason, ...(pod.status.message && { message: String(pod.status.message).slice(0, 200) }) };
  }
  // An init container that failed keeps the app containers from ever starting.
  const init = phase === "Failed" ? (pod.status?.initContainerStatuses ?? [])
    .find(({ state }) => state?.terminated && state.terminated.exitCode !== 0) : undefined;
  // The main container explains the failure best; otherwise the first container that stopped.
  const container = terminated.find(({ name }) => name === "main") ?? terminated[0] ?? init;
  if (!container && phase !== "Failed" && phase !== "Succeeded") return undefined;
  const termination = container?.state.terminated;
  const failure = {
    ...(container && { container: container.name }),
    reason: termination?.reason ?? pod.status?.reason ?? phase,
    ...(termination && Number.isInteger(termination.exitCode) && { exitCode: termination.exitCode }),
    ...(termination?.finishedAt && { finishedAt: termination.finishedAt }),
    ...(!termination && pod.status?.message && { message: String(pod.status.message).slice(0, 200) }),
  };
  const limit = container && pod.spec?.containers?.find(({ name }) => name === container.name)?.resources?.limits?.memory;
  if (failure.reason === "OOMKilled" && limit) failure.limit = limit;
  // The runtime does not always see the kernel's OOM kill (kind's nested containerd, some cgroup setups):
  // the container then ends as Error with SIGKILL's exit code. In a pod nobody is deleting, with a memory
  // limit, that is almost always the OOM killer.
  if (failure.reason === "Error" && failure.exitCode === 137 && limit) {
    failure.likelyOOM = true;
    failure.limit = limit;
  }
  return failure;
}

// "OOMKilled in main (limit 6Gi)", "Error in docker (exit code 1)", "Evicted: The node was low on memory."
export function describeFailure(failure) {
  const where = failure.container ? ` in ${failure.container}` : "";
  if (failure.likelyOOM) return `Killed${where} (exit code 137, likely out of memory; limit ${failure.limit})`;
  const detail = failure.limit ? ` (limit ${failure.limit})`
    : failure.exitCode !== undefined && failure.reason !== "OOMKilled" ? ` (exit code ${failure.exitCode})` : "";
  return `${failure.reason}${where}${detail}${failure.message ? `: ${failure.message}` : ""}`;
}

// Per workspace: the last failure, whether its replacement started, and when. In memory: after a
// controller restart, one more replacement is allowed before the guard applies again.
export function createCrashTracker({ windowMs = crashLoopWindowMs, retentionMs = failureRetentionMs, now = Date.now } = {}) {
  const records = new Map();
  return {
    // A workspace's pod died. "replace" when it should be replaced; "looped" when it was itself a
    // replacement that died within the window, and must be kept.
    died(workspace, uid, failure) {
      const previous = records.get(workspace);
      if (previous?.uid === uid) return previous.looped ? "looped" : "replace";
      // A replacement for a profile change is not a crash: its next death doesn't count as a loop.
      const looped = previous?.replacedAt !== undefined && !previous.notCrash && now() - previous.replacedAt < windowMs;
      records.set(workspace, {
        uid, failure, at: now(), looped, told: false,
        ...(looped && { previous: previous.failure, restartedMinutes: Math.max(1, Math.round((now() - previous.replacedAt) / 60_000)) }),
      });
      return looped ? "looped" : "replace";
    },
    // A planned replacement is reported like a crash and excluded from the crash-loop guard.
    // Retrying the finalizer handoff for the same UID must preserve its notification state.
    replacing(workspace, uid, failure) {
      if (records.get(workspace)?.uid === uid) return;
      records.set(workspace, { uid, failure, at: now(), looped: false, told: false, notCrash: true });
    },
    // The daemon was told about the failure (the launch that found the dead pod said so).
    told(workspace) {
      const record = records.get(workspace);
      if (record) record.told = true;
    },
    // A new pod now serves the workspace: the crash-loop window starts. Returns the failure it
    // replaces if the daemon has not been told yet and it is recent.
    replaced(workspace) {
      const record = records.get(workspace);
      if (!record || record.looped || record.replacedAt !== undefined) return undefined;
      record.replacedAt = now();
      if (record.told || now() - record.at > retentionMs) return undefined;
      record.told = true;
      return record.failure;
    },
    // The crash-loop message for a workspace whose replacement died too, or undefined. With a pod
    // UID, only while that pod is the kept one.
    loopMessage(workspace, uid) {
      const record = records.get(workspace);
      if (!record?.looped || (uid !== undefined && record.uid !== uid)) return undefined;
      return `The sandbox crashed again (${describeFailure(record.failure)}) ${record.restartedMinutes} min after it was ` +
        "restarted, so it is not restarted again. Raise the profile's limits if needed, then stop the sandbox in Paseo " +
        "and launch again.";
    },
    // The last failure, for a while after it happened.
    last(workspace) {
      const record = records.get(workspace);
      if (!record || now() - record.at > retentionMs) return undefined;
      return { ...record.failure, at: new Date(record.at).toISOString(), podUid: record.uid, replaced: !record.looped };
    },
    // The user stopped the sandbox: the next launch starts fresh, without the guard.
    clear(workspace) { records.delete(workspace); },
    // Forgets old records, but never a kept crash: only a stop (or its pod idling out) ends that.
    prune() {
      for (const [workspace, record] of records) {
        if (record.looped) continue;
        if (now() - Math.max(record.at, record.replacedAt ?? 0) > Math.max(windowMs, retentionMs)) records.delete(workspace);
      }
    },
  };
}
