# Controller Lease leadership: first phase

This change adds optional single-writer leadership to the controller. When
`controller.leadership.enabled` is true, the process renews a namespaced Lease,
serves mutations and starts background reconciliation only while it holds that
Lease, reports leadership on `/readyz`, and releases its Lease after HTTP
connections drain during SIGTERM. The Helm default remains leadership disabled,
one replica, and `Recreate`.

This is **not ready for overlapping replicas or rolling upgrades**. The old
controller does not yet detect a newer candidate and step down before Kubernetes
waits for the candidate to become Ready. A successor also cannot know which
workspaces still have exec streams on the old process. Keep the one-replica
`Recreate` strategy until those handoff pieces are implemented and tested.

Before enabling multiple replicas, every controller write path must be
serialized across leadership loss: sandbox create/claim/delete, warm-pool
publish/claim and replacement, idle retirement, and any future mutating
operation. The current request check is cooperative. It cannot revoke an
already-running asynchronous operation, and Kubernetes Pod API writes do not
carry a Lease epoch precondition. Strong fencing therefore requires either an
API design that validates the epoch at the mutation boundary or a handoff that
proves the old process has stopped writing before the new holder performs writes.

Gateway draining and stream tracking are separate work. Even after controller
leadership is integrated, active HTTP/2 exec streams will be interrupted by a
pod termination until both Gateway and controller implement bounded graceful
drain and the rollout gives them time to finish.

## Required follow-up before activation

- Add coordination Lease RBAC and namespaced identity configuration.
- Detect a newer Deployment candidate, stop accepting new mutations, and hand off
  leadership without creating a readiness deadlock.
- Publish active exec workspace identities in drain Leases so the new leader
  suppresses idle retirement until old streams finish.
- Fence all pod and pool mutations, including after asynchronous waits.
- Test competing holders, stale holders, Lease API failures, process pauses,
  stream admission during loss, and every mutation/reconcile path.
- Implement and test Gateway plus controller stream draining.
- Keep Helm replicas fixed at one until these requirements and admission/profile
  compatibility rollout tests are complete.
