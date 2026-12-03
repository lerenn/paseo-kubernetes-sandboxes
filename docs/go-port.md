# Go port compatibility

The reference is the published v0.8.20 source at `99b142b2b33fa2395c16de7476dbdae7339a6952`. The Go package is currently an implementation slice. Deployment templates continue using the Node.js reference.

| Contract | Reference | Go status |
|---|---|---|
| Gateway policy | `controller/gateway.mjs` | Bearer credential hashing, alias-to-principal scoping and privilege boundaries. Verify URL canonicalization edge cases against Node's URL implementation before replacing it. |
| Gateway persistent routes | `controller/gateway.mjs` | Stable principal/workspace hashes, route record format and mode, temp-file sync, rename and directory sync. Handler locking and holder fencing are pending. |
| Gateway upstream | `controller/gateway.mjs`, `controller/sandbox-api.mjs`, `controller/tls.mjs` | HTTP/2 streaming transport with per-call client credentials and trust roots. Request handlers, retry ordering, JSON deadlines and local serving TLS reload are pending. |
| Gateway HTTP and stream handoff | `controller/gateway.mjs`, `controller/http-drain.mjs` | Pending. Preserve API version refusal, method and body validation, status/headers, stream cancellation, readiness and drain deadlines. Release mutation ownership after exec attachment while keeping its stream alive. |
| Shared Lease and storage fencing | `controller/{leadership-runtime,lease,fencing,retire-fenced,session-storage}.mjs` | Pending. Verify Kubernetes ownership, holder replacement and stale-holder writes, durability, and cross-version handoff. |
| Backend controller | `controller/{server,exec,pod,policy,profile-mounts,warm-pool,crash,rolling-replacement,ssh}.mjs` | Pending. Preserve profile discovery, Pod and mount shape, exec byte framing, authorization, workspace ownership, warm reservation/claim, crash behavior and ordered replacement. |
| Packaging | `controller/Dockerfile`, `controller/mcp-relay.mjs`, Helm chart | Pending. Keep the bootstrap and sidecar contracts. Validate new images, command/args, runtime UID, admission and vCluster translation. |

Before switching the executable default, exercise mixed Go/Node Gateway and backend combinations under the existing wire protocol. Add end-to-end coverage for a live HTTP/2 exec during controller and Gateway takeover, the same route PVC across versions, credential rotation, stale-holder rejection, and serialized idle sandbox replacement. Rehearse rolling rollback while retaining the original session and route state. A Go release changes the image identity and needs the corresponding Lab/Forge policy review and rollout validation.
