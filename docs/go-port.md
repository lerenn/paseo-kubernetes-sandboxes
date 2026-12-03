# Go port compatibility

The reference is the published v0.8.20 source at `99b142b2b33fa2395c16de7476dbdae7339a6952`. A Go Gateway executable builds from `controller/go/cmd/gateway`. Deployment templates continue using the Node.js reference while mixed-runtime and cluster parity are validated.

| Contract | Reference | Go status |
|---|---|---|
| Gateway policy | `controller/gateway.mjs` | Bearer credential hashing, alias-to-principal scoping and privilege boundaries. Verify URL canonicalization edge cases against Node's URL implementation before replacing it. |
| Gateway persistent routes | `controller/gateway.mjs` | Stable principal/workspace hashes, route record format and mode, temp-file sync, rename and directory sync. Requests serialize per workspace under a fenced leadership permit. |
| Gateway upstream | `controller/gateway.mjs`, `controller/sandbox-api.mjs`, `controller/tls.mjs` | HTTP/2 streaming transport with per-call client credentials and trust roots. JSON requests have a 12-second deadline and streaming response headers a 30-second deadline. Serving and client credentials use atomic projected Secret revisions. The wire code currently knows only API level 2, matching v0.8.20. |
| Gateway HTTP and stream handoff | `controller/gateway.mjs`, `controller/http-drain.mjs` | Go handler added for discovery, mounts, warm pool, sandbox lifecycle and exec. It releases mutation ownership after exec attachment and drains active streams on shutdown. Mixed-runtime API, half-close, cancellation and credential-rotation validation are still required. |
| Shared Lease and storage fencing | `controller/{leadership-runtime,lease,fencing,retire-fenced,session-storage}.mjs` | Gateway Kubernetes Lease CAS, successor election, holder-Pod fencing and ready gates are implemented and covered by deterministic unit tests. Verify against the real API with Node and Go participants. Controller workspace drain records and session fencing remain pending. |
| Backend controller | `controller/{server,exec,pod,policy,profile-mounts,warm-pool,crash,rolling-replacement,ssh}.mjs` | Pending. Preserve profile discovery, Pod and mount shape, exec byte framing, authorization, workspace ownership, warm reservation/claim, crash behavior and ordered replacement. |
| Packaging | `controller/Dockerfile`, `controller/mcp-relay.mjs`, Helm chart | Pending. Keep the bootstrap and sidecar contracts. Validate new images, command/args, runtime UID, admission and vCluster translation. |

Before switching the executable default, exercise mixed Go/Node Gateway and backend combinations under the existing wire protocol. Add end-to-end coverage for a live HTTP/2 exec during controller and Gateway takeover, the same route PVC across versions, credential rotation, stale-holder rejection, and serialized idle sandbox replacement. Rehearse rolling rollback while retaining the original session and route state. A Go release changes the image identity and needs the corresponding Lab/Forge policy review and rollout validation.

## Disposable mixed-runtime rehearsal

Build the candidate Gateway image from the repository root:

```sh
docker build -f controller/go/Dockerfile -t paseo-go-gateway:disposable .
```

The Gateway release accepts `gateway.runtime=go` with an explicit
`gateway.goImage`. The default remains `node`, and the backend and relay continue
using their existing image. The opt-in is intended for disposable rehearsals.
Keep the route claim, Gateway identity and routing configuration unchanged when
switching the runtime.

Load the Go Gateway, v0.8.20 Node controller and workspace images into your
disposable kind cluster, then run the mixed-runtime variant of the rolling test:

```sh
E2E_NAMESPACE=go-gateway-parity \
E2E_GO_GATEWAY_IMAGE=paseo-go-gateway:disposable \
node .github/scripts/e2e-rolling-handoff.mjs \
  /path/to/disposable-kind.kubeconfig kind-control-plane paseo-controller:v0.8.20
```

The test uses the real v0.8.20 controller with Node and Go Gateway participants.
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
