# Go port compatibility

The reference is the published v0.8.20 source at `99b142b2b33fa2395c16de7476dbdae7339a6952`. The Go runtime binaries build from `controller/go/cmd`. The current chart and production image use Go; the Node.js reference and JavaScript tests remain available for interoperability testing.

| Contract | Reference | Go status |
|---|---|---|
| Gateway policy | `controller/gateway.mjs` | Bearer credential hashing, alias-to-principal scoping and privilege boundaries. Verify URL canonicalization edge cases against Node's URL implementation before replacing it. |
| Gateway persistent routes | `controller/gateway.mjs` | Stable principal/workspace hashes, route record format and mode, temp-file sync, rename and directory sync. Requests serialize per workspace under a fenced leadership permit. |
| Gateway upstream | `controller/gateway.mjs`, `controller/sandbox-api.mjs`, `controller/tls.mjs` | HTTP/2 streaming transport with per-call client credentials and trust roots. JSON requests have a 12-second deadline and streaming response headers a 30-second deadline. Serving and client credentials use atomic projected Secret revisions. The wire code currently knows only API level 2, matching v0.8.20. |
| Gateway HTTP and stream handoff | `controller/gateway.mjs`, `controller/http-drain.mjs` | Go handler added for discovery, mounts, warm pool, sandbox lifecycle and exec. It releases mutation ownership after exec attachment and drains active streams on shutdown. Mixed-runtime API, half-close, cancellation and credential-rotation validation are still required. |
| Shared Lease and storage fencing | `controller/{leadership-runtime,lease,fencing,retire-fenced,session-storage}.mjs` | Gateway Kubernetes Lease CAS, successor election, holder-Pod fencing and ready gates are implemented and covered by deterministic unit tests. Verify against the real API with Node and Go participants. Controller workspace drain records and session fencing remain pending. |
| Backend controller | `controller/{server,exec,pod,policy,profile-mounts,warm-pool,crash,rolling-replacement,ssh}.mjs` | Pending. Preserve profile discovery, Pod and mount shape, exec byte framing, authorization, workspace ownership, warm reservation/claim, crash behavior and ordered replacement. |
| Packaging | `controller/Dockerfile`, `controller/mcp-relay.mjs`, Helm chart | The scratch runtime packages Go binaries for the controller, Gateway, MCP relay, session bootstrap, and explicit fenced-writer recovery. Validate combined image behavior, admission and vCluster translation before release. |

Before releasing, exercise mixed Go/Node Gateway and backend combinations under the existing wire protocol. Add end-to-end coverage for a live HTTP/2 exec during controller and Gateway takeover, the same route PVC across versions, credential rotation, stale-holder rejection, and serialized idle sandbox replacement. Rehearse rolling rollback while retaining the original session and route state. A Go release changes the image identity and needs the corresponding Lab/Forge policy review and rollout validation.

## Admission during the first Go upgrade

The pre-upgrade session bootstrap uses `/paseo-session-bootstrap`. The old
release's admission policy admits the old shell command only. Helm runs
pre-upgrade hooks before it updates normal resources.

After all old writers have stopped, stage the target release's exact
session-claim policy and binding before running its Helm upgrade hook.
Validate that the target Job-shaped Pod is admitted for the Job controller
and that a different command is denied. Where there are both host and guest
admission policies, stage the reviewed host changes first, then the guest
changes. Rollback uses the same ordering for the target legacy policies and
rollback Job shape.

## Disposable mixed-runtime rehearsal

Build the candidate runtime image from the repository root:

```sh
docker build -f controller/Dockerfile -t paseo-controller:go .
```

Load the candidate, a v0.8.20 Node reference Gateway image, the workspace image,
and a separate Node.js TLS fixture image into the disposable kind cluster.
The reference Gateway chart must be from the same v0.8.20 release. Keep the
route claim, Gateway identity and routing configuration unchanged during
the mixed-runtime rehearsal.

```sh
E2E_NAMESPACE=go-gateway-parity \
E2E_NODE_GATEWAY_CHART=/path/to/v0.8.20/charts/paseo-sandboxes \
E2E_NODE_GATEWAY_IMAGE=paseo-controller:v0.8.20 \
E2E_FIXTURE_IMAGE=node:22-bookworm-slim \
node .github/scripts/e2e-rolling-handoff.mjs \
  /path/to/disposable-kind.kubeconfig kind-control-plane paseo-controller:go
```

The test rolls the Gateway from Node to Go and back against the candidate backend.
It verifies Lease handoff with an in-flight mutation, shared route ownership,
active HTTP/2 streaming across both runtime switches, transcript persistence,
and a separate chart-managed Gateway claim rehearsal. The kind storage fixture
uses local hostPath and does not verify multi-node CSI behavior or production
admission.

For cleanup, scale the Gateway and controller Deployments to zero and wait for
their Pods to stop before uninstalling their Helm releases. The retiring
processes still need their service-account tokens and Lease RBAC to release
leadership. Remove only the disposable namespace, its retained claims and
volumes, and its own admission policy resources after shutdown.
