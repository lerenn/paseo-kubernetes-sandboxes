# Controller Lease leadership: first phase

This change adds optional single-writer leadership to the controller. When
`controller.leadership.enabled` is true, the process renews a namespaced Lease,
serves mutations and starts background reconciliation only while it holds that
Lease, reports leadership on `/readyz`, and releases its Lease after HTTP
connections drain during SIGTERM. The Helm default remains leadership disabled,
one replica, and `Recreate`.

The opt-in path now uses `RollingUpdate` with one desired replica, `maxSurge: 1`
and `maxUnavailable: 0`. The active controller detects a running pod with a new
Deployment template hash, becomes unready, refuses new mutations, waits for
in-flight writes, records workspaces with active exec streams in drain Leases,
and releases leadership. The successor will not take an expired Lease from a
still-running holder pod. The new leader reads drain Leases and skips idle
retirement for those workspaces. The old process continues serving its existing
exec streams until Kubernetes terminates it or the configured grace period ends.

This remains a prototype, not a rollout-ready guarantee. The handoff test models
the Lease and drain sequence with fakes. A kind upgrade test with a real long exec
is still required before enabling it in Lab. Lease checks are cooperative rather
than a Kubernetes API epoch fence, so every path must continue to be audited for
in-flight writes.

Before enabling multiple replicas, every controller write path must be
serialized across leadership loss: sandbox create/claim/delete, warm-pool
publish/claim and replacement, idle retirement, and any future mutating
operation. The current request check is cooperative. It cannot revoke an
already-running asynchronous operation, and Kubernetes Pod API writes do not
carry a Lease epoch precondition. Strong fencing therefore requires either an
API design that validates the epoch at the mutation boundary or a handoff that
proves the old process has stopped writing before the new holder performs writes.

Gateway upgrades still interrupt active HTTP/2 streams. Gateway needs its own
bounded drain before it can use a rolling strategy. Admission and profile
changes also need compatibility validation because the new controller may
create pod shapes the current policy rejects.

## Required follow-up before activation

- Run a kind e2e rollout with a long exec, a new launch during handoff, the old
  stream finishing, and exactly one retirement after the drain Lease clears.
- Test Lease API loss, a paused process, stale holders, and every mutation and
  reconciliation path under leadership changes.
- Implement and test Gateway stream draining before allowing Gateway rollouts.
- Validate old and new sandbox pod forms against overlapping admission policies
  before changing controller or profile settings in Lab.
- Keep leadership disabled in Lab until controller, Gateway, and admission
  rollout tests pass.
