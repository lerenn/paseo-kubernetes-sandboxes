// Kubernetes Lease helper. This is intentionally a primitive: callers must still
// fence every side effect and gate readiness/streams before enabling replicas.
export function createLeaseLeadership({ kube, name, identity, now = Date.now, durationMs = 15_000, canTakeoverExpired = async () => true }) {
  if (!kube || !name || !identity || !Number.isFinite(durationMs) || durationMs < 3_000) {
    throw new Error("Lease leadership requires kube, name, identity, and a duration of at least 3 seconds.");
  }
  let lease;
  let epoch = 0;
  let held = false;
  const expired = (candidate, at) => !candidate?.spec?.holderIdentity ||
    Date.parse(candidate.spec.renewTime) + Number(candidate.spec.leaseDurationSeconds) * 1000 <= at;
  const result = () => ({ held, epoch });

  async function contend() {
    const at = now();
    const current = await kube.getLease(name);
    if (!current) {
      try {
        lease = await kube.createLease({
          apiVersion: "coordination.k8s.io/v1", kind: "Lease", metadata: { name },
          spec: { holderIdentity: identity, leaseDurationSeconds: Math.ceil(durationMs / 1000),
            acquireTime: new Date(at).toISOString(), renewTime: new Date(at).toISOString(), leaseTransitions: 1 },
        });
        held = true;
        epoch = Number(lease.spec.leaseTransitions);
      } catch (error) {
        held = false;
        if (error.status !== 409) throw error;
      }
      return result();
    }
    const ours = current.spec?.holderIdentity === identity;
    if (!ours && !expired(current, at)) {
      held = false;
      lease = current;
      return result();
    }
    if (!ours && !(await canTakeoverExpired(current.spec?.holderIdentity, current))) {
      held = false;
      lease = current;
      return result();
    }
    const transitions = Number(current.spec?.leaseTransitions ?? 0) + (ours ? 0 : 1);
    const timestamp = new Date(at).toISOString();
    const next = { ...current, spec: { ...current.spec, holderIdentity: identity,
      leaseDurationSeconds: Math.ceil(durationMs / 1000), acquireTime: ours ? current.spec.acquireTime : timestamp,
      renewTime: timestamp, leaseTransitions: transitions } };
    try {
      lease = await kube.replaceLease(name, next);
      held = true;
      epoch = transitions;
    } catch (error) {
      held = false;
      lease = undefined;
      if (error.status !== 409) throw error;
    }
    return result();
  }

  async function assertCurrent() {
    if (!held) return false;
    const current = await kube.getLease(name);
    if (current?.spec?.holderIdentity !== identity || Number(current.spec?.leaseTransitions) !== epoch || expired(current, now())) {
      held = false;
      lease = current;
    }
    return held;
  }

  async function release() {
    if (!held) return false;
    const current = await kube.getLease(name);
    if (current?.spec?.holderIdentity !== identity || Number(current.spec?.leaseTransitions) !== epoch) {
      held = false;
      lease = current;
      return false;
    }
    const next = { ...current, spec: { ...current.spec, holderIdentity: "", renewTime: new Date(now()).toISOString() } };
    try {
      await kube.replaceLease(name, next);
    } catch (error) {
      if (error.status !== 409) throw error;
      held = false;
      return false;
    }
    held = false;
    lease = undefined;
    return true;
  }

  return { contend, assertCurrent, release, state: result };
}
