export function hasReplacementController(pods, currentName, currentTemplateHash) {
  return pods.some((pod) => pod.metadata.name !== currentName && !pod.metadata.deletionTimestamp &&
    pod.status?.phase === "Running" && pod.metadata.labels?.["pod-template-hash"] !== currentTemplateHash);
}

export function activeWorkspaceNames(activity) {
  return [...activity.entries()].filter(([, entry]) => entry.active > 0).map(([name]) => name);
}

export function activeWorkspaceNamesFromLeases(leases, now = Date.now()) {
  return new Set(leases.flatMap((lease) => {
    const expiresAt = Date.parse(lease.spec?.renewTime) + Number(lease.spec?.leaseDurationSeconds ?? 0) * 1000;
    if (!Number.isFinite(expiresAt) || expiresAt <= now) return [];
    try {
      const names = JSON.parse(lease.metadata?.annotations?.["paseo.dev/active-workspaces"] ?? "[]");
      return Array.isArray(names) ? names.filter((name) => typeof name === "string") : [];
    } catch {
      return [];
    }
  }));
}

export function createControllerHandoff({ leadership, hasInflightWrites, publishDrainRecord, onStepDown }) {
  let steppingDown = false;
  let released = false;

  async function settle() {
    if (!steppingDown || released || hasInflightWrites()) return false;
    await publishDrainRecord();
    await leadership.release();
    released = true;
    return true;
  }

  async function begin() {
    if (!steppingDown) {
      steppingDown = true;
      onStepDown();
    }
    return settle();
  }

  return { begin, settle, state: () => ({ steppingDown, released }) };
}
