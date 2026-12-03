// Kubernetes MicroTime requires six fractional digits, while Date supplies three.
const microTime = (time) => new Date(time).toISOString().replace(/Z$/, "000Z");

// The resourceVersion on every update makes acquisition and release compare-and-swap.
export function createLeaseLeadership({ kube, name, identity, now = Date.now, durationMs = 15_000,
  canTakeoverExpired = async () => true, canAcquire = canTakeoverExpired, holderAnnotations = {} }) {
  if (!kube || !name || !identity || !Number.isFinite(durationMs) || durationMs < 3_000) {
    throw new Error("Lease leadership requires kube, name, identity, and a duration of at least 3 seconds.");
  }
  let lease;
  let epoch = 0;
  let held = false;
  const expired = (candidate, at) => {
    if (!candidate?.spec?.holderIdentity) return true;
    const expiresAt = Date.parse(candidate.spec.renewTime) + Number(candidate.spec.leaseDurationSeconds) * 1000;
    return !Number.isFinite(expiresAt) || expiresAt <= at;
  };
  const result = () => ({ held, epoch });

  function metadata(current, updates) {
    const annotations = { ...current?.metadata.annotations };
    for (const [key, value] of Object.entries(updates)) {
      if (value === null) delete annotations[key];
      else annotations[key] = value;
    }
    return { ...current?.metadata, name, annotations };
  }

  async function contend({ acquire = true } = {}) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const current = await kube.getLease(name);
      lease = current;
      const at = now();
      const holder = current?.spec?.holderIdentity;
      const ours = holder === identity;
      if (!ours && (!acquire || (current && (!expired(current, at) || !await canAcquire(holder, current))))) {
        held = false;
        return result();
      }
      const transitions = Number(current?.spec?.leaseTransitions ?? 0) + (ours ? 0 : 1);
      const timestamp = microTime(at);
      const next = {
        ...current, apiVersion: "coordination.k8s.io/v1", kind: "Lease",
        metadata: metadata(current, ours ? {} : holderAnnotations),
        spec: { ...current?.spec, holderIdentity: identity, leaseDurationSeconds: Math.ceil(durationMs / 1000),
          acquireTime: ours ? current.spec.acquireTime : timestamp, renewTime: timestamp, leaseTransitions: transitions },
      };
      try {
        lease = current ? await kube.replaceLease(name, next) : await kube.createLease(next);
        held = true;
        epoch = transitions;
        return result();
      } catch (error) {
        if (error.status !== 409) throw error;
      }
    }
    held = false;
    return result();
  }

  async function assertCurrent() {
    if (!held) return false;
    const current = await kube.getLease(name);
    // Do not change the local Lease state from the request path. A read may finish
    // after a newer renewal or release, and must not overwrite that state.
    return held && current?.spec?.holderIdentity === identity && Number(current.spec?.leaseTransitions) === epoch && !expired(current, now());
  }

  async function release(annotations = {}) {
    const current = await kube.getLease(name);
    if (current?.spec?.holderIdentity !== identity || Number(current.spec.leaseTransitions) !== epoch) {
      held = false;
      lease = current;
      return false;
    }
    const next = { ...current, metadata: metadata(current, annotations),
      spec: { ...current.spec, holderIdentity: "", renewTime: microTime(now()) } };
    try { lease = await kube.replaceLease(name, next); }
    catch (error) {
      if (error.status === 409) return false;
      throw error;
    }
    held = false;
    return true;
  }

  return { contend, assertCurrent, release, state: result, record: () => lease };
}
