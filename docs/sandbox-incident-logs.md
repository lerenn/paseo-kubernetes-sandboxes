# Sandbox incident logs

Start with the Paseo workspace ID and an incident start time in UTC. The plugin
writes single-line `sandbox.lifecycle` version 1 records through Paseo's existing
plugin log. `launchId` identifies one hook attempt and changes on retry.
`reservationId` identifies a prepared checkout. An `assigned` checkout event
joins that reservation's earlier activity to the workspace. A `wrapped` launch
means the hook returned a wrapper. A `ready` provisioning event means the
controller reported a ready pod. A stop marked `requested` is a successful stop
request, and deletion must be confirmed independently.

## Query Lab

Run from the Lab host Kubernetes context. Replace the first two values. Include
the reservation ID from an assignment event, the launch ID, or a replaced pod
UID when expanding the search. An empty value disables that match.

```bash
ns=anyshift-vcluster
since=2026-12-07T10:00:00Z
workspace=wks_REPLACE_ME
reservation=
launch=
pod_uid=

for pod in $(kubectl -n "$ns" get pods -o name | sed -n '/^pod\/paseo-[0-9]/p'); do
  kubectl -n "$ns" logs "$pod" -c paseo --since-time="$since"
done | jq -Rc --arg w "$workspace" --arg r "$reservation" --arg l "$launch" --arg p "$pod_uid" '
  fromjson? | . as $outer |
  ($outer.message | fromjson?) |
  select(.event == "sandbox.lifecycle" and .version == 1) |
  select(($w != "" and .workspaceId == $w) or
         ($r != "" and .reservationId == $r) or
         ($l != "" and .launchId == $l) or
         ($p != "" and .podUid == $p))
' | jq -sc 'sort_by(.time)[]'
```

For a restarted daemon container, run the same `kubectl logs` with
`--previous` and the same filter. An already deleted pod cannot be queried
through this endpoint. For a live daemon, `paseo plugin logs kubernetes-sandbox
--json` shows the recent plugin output at the selected daemon.

Find current pod IDs from **Kubernetes Sandbox → Pods**. Given a reservation ID,
the controller's pod label also provides the lookup. Use the resulting name or
UID to inspect the pod's lifecycle without printing its environment or spec.

```bash
kubectl -n "$ns" get pods -l "paseo.dev/reservation=$reservation" -o json |
  jq -c '.items[] | {pod: .metadata.name, podUid: .metadata.uid,
                     phase: .status.phase, deletedAt: .metadata.deletionTimestamp}'

pod_name=REPLACE_ME
for controller in $(kubectl -n "$ns" get pods -o name |
                      sed -n '/^pod\/paseo-\(standard\|docker\)-sandbox-controller-/p'); do
  kubectl -n "$ns" logs "$controller" -c controller --since-time="$since"
done | jq -Rc --arg p "$pod_name" --arg r "$reservation" '
  fromjson? |
  select(($p != "" and .pod == $p) or ($r != "" and .reservation == $r)) |
  {action, pod, reservation, profile, reason}
'
```

Host labels on translated vCluster pods may differ. Use the same selector in the
guest context if the host selector is empty. The controller's cold-start
`workspace` field is its computed sandbox name. Join it via the pod assignment
or name when available. Per-exec results and durable joins through Gateway
routing, replaced pods, and pod deletion are tracked in
[#109](https://github.com/lerenn/paseo-kubernetes-sandboxes/issues/109).

## What survives

- Paseo's plugin log tail is in memory. The Core implementation inspected caps
  it at 500 entries or 256 KiB per plugin and forwards entries to the daemon
  logger at info level. A daemon restart resets that tail.
- Lab's kubelet reported a 10 MiB rotation size and five files per container on
  the node checked. `kubectl logs` serves the latest file for a container.
  `--previous` can recover the immediately previous container instance if the
  pod and its logs remain on the node. Older rotated files require an authorized
  node-side read and can disappear as rotation or pod cleanup proceeds.
- Loki is configured with S3-backed storage. Lab's Alloy file source points at
  `/var/log/pods`, but its running DaemonSet has no host log mount. The Loki
  query returned no matching Lab daemon, Gateway, or controller streams in the
  checked 24-hour window. Treat central recovery and any retention window as
  unverified. The seven-day old-sample limit is an ingestion rule.
- The daemon's persisted setup and reservation records preserve current state
  while their volume and records remain. They are operational state, so later
  retries and cleanup can overwrite or delete them. Keep incident queries on
  the allowlisted log fields. Setup records can contain command diagnostics.

Lab acceptance still needs to demonstrate the new events in a real launch and
verify the supported collection path. Retention and collection settings were
left as found.

## Setup and warm eligibility

The warm checkout can prepare verified Git files and linked
submodules only. Workspace setup still runs through Paseo after the checkout is adopted. When
Git ident or line-ending conversions prevent exact verification, the daemon emits a
`sandbox.lifecycle` reservation event with outcome `ineligible` and reason `checkout-conversion`.
Paseo can still create the workspace through the cold path. If setup changes the mount plan before
launch, the controller compares it with the standby's mounts and starts cold when they differ.
Those launches report an `incompatible` warm outcome and do not count as autosizing demand.
