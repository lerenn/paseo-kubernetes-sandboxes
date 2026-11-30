# Set up Paseo Kubernetes Sandbox

## Administrator setup

Use Kubernetes 1.34 or later. A complete Helm installation requires one Gateway release and a Standard backend release. Deploy Docker as a separate backend release in a namespace approved for its privileged sidecar. Each backend controller manages its own pods through namespace-scoped RBAC. Expose the Gateway to Paseo over private HTTPS with bidirectional HTTP/2.

### Prepare shared storage and a profile

The daemon and the sandbox pods need concurrent access to the same files. Use a ReadWriteMany volume when they can run on different nodes. Pre-create the PVCs in the controller namespace and make the paths writable by the UID and GID in the sandbox image.

For a PVC mounted on the daemon at `/srv/paseo/worktrees`, a worktree at `/srv/paseo/worktrees/feature` is mounted in the pod at that same absolute path from the PVC subdirectory `feature`. Use a mapping's `subPath` when the daemon's base directory corresponds to a subdirectory of the claim. Paths must sit below the configured base directory.

Linked Git worktrees also need a `repository` mapping. The controller mounts the common Git directory at its original absolute path so the worktree's `.git` pointer resolves. The repository mapping may use the same PVC with a different base or subdirectory. Use an image containing a POSIX shell, `env`, Git, and the tools your agents require. Provide image pull secrets, resources, sidecars and pod placement through the profile where needed. Name the default profile `standard` so Paseo can preselect it when authorized. Standard containers run with privilege escalation disabled, all capabilities dropped and the runtime default seccomp profile. Sandbox pods do not mount a ServiceAccount token.

Set CPU, memory and ephemeral-storage requests and limits in `container.resources` for the main container, `sidecars[].resources` for ordinary sidecars, `docker.resources` for the managed Docker sidecar, and `podSpec.initContainers[].resources` for init containers. The Profiles table lists these administrator-configured values per container starting with controller and plugin v0.5.6. **Unset** means the field is omitted from the container configuration. Kubernetes admission can supply defaults. **Unavailable from controller** means the controller did not return resource metadata.

Set `controller.profiles.<profile>.warmPoolCount` to the number of standby replicas for that backend profile. Omit it or set it to `0` to disable warming. Helm manages a separate Deployment that pulls only the profile's main image. Starting with chart v0.6.7, the Deployment and its standby pods use the `sbx-warm-` prefix. The pods carry the `app.kubernetes.io/component=image-warmer` label and belong to the Deployment through its ReplicaSet. During an upgrade, prune the previous standby Deployment if your GitOps configuration leaves it in place. Standby pods use a non-root shell and carry no workspace volumes, workload credentials, init containers or sidecars. Kubernetes can use the profile's image pull secret references to fetch a private image. Warming a Docker profile only pulls its main image and leaves the Docker daemon off.

The standby Deployment uses the profile's node placement settings and runtime class. Review placement rules that depend on pod labels, and ensure namespace admission and quotas allow these pods. Each workspace still gets a fresh pod with its exact worktree `subPath`. The scheduler places it normally. When a node already has the image and uses `IfNotPresent`, the kubelet reports that the image is already present on the machine. A workspace can land on a different node, and the cache and registry remain subject to the image pull policy. Scheduling, volume mounts, image checks, sidecar readiness and startup can still add latency. Changing the count updates only the standby Deployment and leaves the controller's workspace profile configuration intact.

### Trusted shared-project standby pods

Set `trustedSharedProjects` and a positive `warmPoolCount` on a non-Docker backend profile to keep prestarted workspace pods. Use a dedicated Gateway principal and backend principal for one Paseo daemon. Grant the profile only to workspaces that trust one another with write access. Every claimed pod can access the entire configured worktree root and all registered project directories in that daemon's published inventory. A claimed pod retains those mounts until it stops.

```yaml
warmPoolCount: 1
worktree:
  claimName: paseo-worktrees
  basePath: /srv/paseo/worktrees
  subPath: worktrees
trustedSharedProjects:
  daemonHome: /home/paseo
  projects:
    - claimName: paseo-projects
      basePath: /srv/paseo/projects
      subPath: projects
```

A dedicated non-hidden project base such as `/home/paseo/src` can hold projects under the daemon home. The controller mounts the mapped projects individually. Each registered project below `/srv/paseo/projects` is mounted at its original absolute path. For example, `/srv/paseo/projects/app` mounts `projects/app` from the claim shown above. A linked worktree can use the `.git` directory already inside a mounted project. Set a separate `repository` mapping when the common Git directory lives elsewhere. Verify with the storage operator that each PVC and daemon path refers to the same backing directory, that their permissions allow the intended writes, and that no export aliases unrelated projects, daemon state or credentials. Mount only explicitly selected provider files with `sharedHome`. The Standard image needs its harness binaries installed and any configured provider files prepared before deployment.

On the Paseo daemon, set `PASEO_SANDBOX_PROJECT_CLI` to the absolute path to the Paseo CLI, and `PASEO_SANDBOX_PROJECT_DAEMON` to the daemon's explicit local endpoint, such as `127.0.0.1:6767` on Lab. Set `PASEO_SANDBOX_PROVIDER_FILES` to a JSON array of the canonical daemon-side paths of the mounted provider credential and configuration files. Use `[]` for an image that uses no file-backed provider configuration. These are daemon environment variables inherited by the plugin process. The plugin reads the authoritative project registry while idle and before launch, and publishes file metadata revisions without transmitting file contents. If a registered checkout has an invalid path or lacks a unique PVC mapping, the pool stops issuing new assignments until the inventory is valid again.

A new workspace waits for an eligible Ready pod and starts its commands there. The controller replenishes the pool after assignment. Reusable pods use `sbx-<id>` names. The `paseo.dev/pool` label identifies the pool, and `paseo.dev/assignment` marks a claimed pod. Pods created before this naming change keep their original names. Changes to project inventory and provider file revisions replace unclaimed standbys. Stop a claimed workspace to switch it to a new set of mounts. Set the count to zero to disable new standby assignments. Profiles without `trustedSharedProjects` keep per-workspace mounts and can use image warming. Docker profiles use per-workspace mounts.

Ephemeral storage covers local pod storage usage such as writable layers, logs and disk-backed `emptyDir` volumes. Persistent worktrees and repositories use shared RWX PVCs. `docker.sizeLimit` caps the separate Docker state `emptyDir` volume and is configured separately from container ephemeral-storage requests and limits.

Treat each profile's storage roots as authorization boundaries. A token holder may request worktrees and repository metadata anywhere below the roots of its permitted profiles. Use separate storage roots for mutually untrusted daemons. Tokens partition pod operations by principal. The shared checkout and common Git directory remain writable from both the daemon and pod. Use dedicated credentials inside sandbox images or administrator-managed mounts where Git or package registries require them. Forwarded command environment values and arguments are present in Kubernetes exec requests and can appear in API audit logs.

### Optional shared daemon home

The daemon can mount a ReadWriteMany NFS claim at `/home/paseo`. Workspace pods can use individual provider files from the same export. Enable this per authorized backend profile under `controller.profiles.<id>`, in both Standard and Docker releases where needed. The workspace image must run the harness as a user with `HOME=/home/paseo` and matching UID/GID access. The claim must exist in each backend namespace that references it.

```yaml
worktree:
  claimName: paseo-home
  basePath: /home/paseo/.paseo/worktrees
  subPath: .paseo/worktrees
  pathDepth: 2                       # project ID / worktree slug
sharedHome:
  claimName: paseo-home
  mounts:
    - subPath: .codex/auth.json
      mountPath: /home/paseo/.codex/auth.json
      access: ro
    - subPath: .codex/config.toml
      mountPath: /home/paseo/.codex/config.toml
      access: ro
    - subPath: .claude/.credentials.json
      mountPath: /home/paseo/.claude/.credentials.json
      access: ro
    - subPath: .claude/settings.json
      mountPath: /home/paseo/.claude/settings.json
      access: ro
```

This example assumes file-backed provider login and a claim rooted at the daemon home. Use only the entries the installed harnesses require. Codex reads `config.toml` and, with file-backed login, `auth.json` under `CODEX_HOME` (default `~/.codex`). Claude Code uses `~/.claude/settings.json` and can use `~/.claude/.credentials.json` for file-backed login on Linux. Check the pinned build's effective `CLAUDE_CONFIG_DIR`, the location and need for its separate global `.claude.json`, and which files the build needs to write. Prefer keeping mutable Claude global state local to the pod. Adjust each source and destination and set the harness environment where your deployment uses custom paths. Keychain-backed logins require separate authentication configuration.

For file-backed login using the default provider homes, use `sharedHome.providers: {codex: true, claude: true}` under the backend profile. This adds the four read-only files shown above. Remove those entries from `mounts` if the corresponding preset is enabled. Additional disjoint explicit mounts may be kept in the list.

Create `/home/paseo/.codex` and `/home/paseo/.claude` in the workspace image before switching to its runtime user. For example, with image user and group 1000, use `RUN install -d -m 0700 -o 1000 -g 1000 /home/paseo/.codex /home/paseo/.claude`. During image validation, run these checks as the workspace user for each enabled provider.

```sh
for dir in /home/paseo/.codex /home/paseo/.claude; do
  test "$(stat -c %u "$dir")" = "$(id -u)" && test -w "$dir" && test -x "$dir" || exit 1
done
```

As the daemon user, check that each selected source is a regular file with the expected numeric owner and group and is readable by the workspace identity. Match the daemon and sandbox UID/GID or grant access to a dedicated shared group. Keep authentication files private. Run the checks against the mounted filesystem so NFS permissions are included.

Prepare the exact source files and directories, with their correct types, before enabling the profile. Use `access: ro` for private configuration and pre-provisioned credential files. Use `access: rw` only for a reviewed path that requires writes, such as a dedicated provider-only directory that contains no other daemon or harness state. A file mounted with `subPath` remains bound to its original inode when the source is atomically replaced. Recreate the sandbox to pick up the replacement. Harnesses that need to rename files or write refreshed tokens need a separately reviewed writable directory layout. Coordinate refresh with a single writer during maintenance.

The controller limits these mounts to the main workspace container. The managed Docker sidecar receives the workspace worktree and its existing Docker mounts. Keep the Docker profile restricted to trusted workspaces with access to its privileged daemon. Leave `sharedHome` unset to retain the existing pod spec. Use a narrow worktree base and match `pathDepth` to your leaf layout. Keep any linked-Git mapping under its own reviewed root. Check every PVC and export mapping for aliases to protected data. Keep daemon configuration, session DB and side files, service credentials and other worktrees outside the selected sources. Review sources for symlinks, hard links and nested exports back to protected data, and keep selected provider files and their parents under trusted ownership.

#### Migrate an existing daemon home

1. In Lab's reviewed IaC, provision a private RWX export and stage an isolated copy target. Record the current daemon image, UID/GID, environment, volume and mount paths, and snapshot the existing home. Inventory source and destination metadata for mount selections without logging credential contents.
2. As a storage operator, seed the entire home into the staged target, including hidden files, preserving numeric ownership, modes, timestamps, symlinks, hard links, ACLs and extended attributes. For rsync, use `-aHAX --numeric-ids` with source and destination directory trailing slashes. Validate that the chosen NFS server and copy identity can preserve the metadata despite root squash. Investigate any preservation failures before cutover.
3. Pause launches, drain sandboxes and stop the daemon and other writers. Take a consistent backup, then repeat the sync while the source is quiesced. Reconcile reviewed deletions on the dedicated target and check for a clean verification pass without printing file contents. Keep the original volume and snapshot for rollback.
4. Mount the target at the same daemon home path and start the daemon with selected workspace mounts still disabled. Keep launches paused. Validate ownership and access as the production UID/GID, daemon startup and session inventory, and the worktree and linked Git paths. Check effective harness paths and file types without dumping credentials. Check the exact workspace Pod and negative cases with [launch preflight](#launch-preflight), including guest and translated host admission where applicable. Verify that the profile allowlists grant only the intended daemons, and that any image warmers remain storage-free.
5. After Lab reviews the results, enable the selected mounts and reopen existing sandboxes as approved. If validation fails, pause writers and remove the mount opt-in, then restore the previous daemon volume and settings. If the new volume accepted writes, snapshot it and reconcile them with the previous volume while both sides are quiesced before restoring service.

### Optional Docker profile for trusted workspaces

Define a separate profile with `docker.enabled: true` and a Docker-in-Docker image in `docker.image`. The main image needs the Docker CLI. The chart example includes the optional settings. Include the Docker profile in only the principal allowlists that need it. Paseo displays **Docker (privileged)** and requires a user to select it.

The sidecar runs privileged and shares the workspace's exact worktree mount path and PVC subdirectory, so Docker bind mounts reference the same files. It listens on a Unix socket shared with the main container. The controller sets `DOCKER_HOST` and keeps daemon-host Docker settings from overriding it. Set `docker.socketGroup` and the main container's supplemental groups for non-root access. Docker and containerd data live on a separate disk-backed `emptyDir`. Use `docker.sizeLimit` to bound that storage and `docker.resources` to set resource requests and limits.

Docker requires a cluster and namespace that allow privileged containers. Give access only to trusted daemons and workspaces. A privileged sidecar has broad node access. Docker images, containers and volumes in this sandbox are discarded when the sandbox pod is deleted.

Use a dedicated Docker backend and namespace with separate storage and profile grants. Keep ordinary namespaces on their existing Pod Security settings. On Kubernetes 1.34 or newer, enable the chart's validating policy for the dedicated guest namespace. In a shared installation values file, put these settings under `releases.docker`.

```yaml
docker:
  admission:
    enabled: true
    profile: docker
    replicaSetControllerUsername: system:serviceaccount:kube-system:replicaset-controller
```

Set `image` for the controller, `controller.profiles.docker.image` for the workspace, and `controller.profiles.docker.docker.image` for the sidecar to approved digest references. Configure a single Docker profile, with `warmPoolCount: 0`, the default workspace ServiceAccount, and controller-managed volumes. Use workspace path components that start with an ASCII letter, digit, underscore or hyphen and contain only those characters and dots. The policy uses the resolved claim and path mappings, provider mounts and Docker parameters from that release. The namespace-scoped Deny binding denies other Pods there. Confirm the ReplicaSet controller's API user with the cluster operator if your distribution uses a different identity.

For a new guest, install in a namespace that still enforces ordinary Pod Security. Allow the policy and Deny binding to take effect, then verify that an unapproved Pod is rejected by that binding and the controller Pod is accepted. Only then may the cluster operator set the dedicated guest namespace's privileged enforcement label. Run the full launch preflight below before granting Docker access. Restrict workload and exec permissions in the guest namespace to the controller and trusted operators.

For migration, pause Docker launches and keep the existing guard active. Stage the chart policy and binding with the same approved digests, claims, mounts and settings as the current release. Verify that both guards are installed and that the new policy has no CEL warnings. Use a known-safe forbidden fixture to observe denial from the new binding and verify acceptance of the intended Pod. Retire the old guard only after the new guard is verified. If the old guard cannot admit the upgrade shape, restore ordinary Pod Security while switching guards and keep launches paused. Before removing a guard or uninstalling the Docker release, restore ordinary Pod Security or verify an equivalent replacement Deny binding is active. The chart retains the guard on Helm uninstall and requires confirmation for Argo CD prune or deletion. Remove retained admission resources after deactivation. In Argo CD stage these steps separately so reconciliation keeps the guard in place.

For vCluster deployments the host operator owns admission for translated Pods and verifies it independently. The [standalone guest admission example](../examples/docker-guest/README.md) remains available for manual installations. The Gateway and plugin still carry the explicit privilege flag when a backend sets `appendPrivilegedSuffix: false` to publish its configured profile label verbatim.

### Namespace and claim provisioning

The chart uses the release namespace and its existing claims by default. Set `namespace.create: true` and `namespace.labels` to manage a new namespace. Use a single release to own it and leave this option disabled for existing namespaces. Omit the privileged enforcement label from chart-managed labels. Set it separately only after the Docker admission gate above.

Declare new claims in the release that uses them and keep referencing their names through the profile mappings or `gateway.stateClaimName`.

```yaml
persistentVolumeClaims:
  paseo-home:
    accessModes: [ReadWriteMany]
    size: 20Gi
    storageClassName: ""
    volumeName: paseo-home-guest-alias
```

If the claim should use dynamic provisioning, omit `volumeName` and use a suitable storage class. For static prebinding, the cluster operator provisions a PV for each claim. Set the claim's `volumeName` to that PV and the same `storageClassName` on both resources. Use an empty class on both sides for classless prebinding. Reserve the PV with a matching `claimRef.namespace` and `claimRef.name`, and verify capacity, access modes and volume mode agree. Use a `Retain` reclaim policy for an existing daemon export, and confirm that each vCluster storage alias points at the intended export. The chart places Helm's keep annotation on managed namespaces and claims. Configure corresponding retention in your GitOps controller before managing persistent resources with it.

### Launch preflight

Controller and Gateway probes report listener health. Authenticated
`GET /v1/gateway/profiles` confirms routing and profile grants. Run the
following checks separately before enabling a profile for workspace launches.

1. As a cluster operator, inspect every existing claim referenced by the
   profile in the backend namespace. Verify the `Bound` phase, the expected
   volume and access mode, and that its backing directories match the daemon's
   worktree and Git roots. For example, one RWX claim can hold both mappings.

   ```yaml
   worktree:
     claimName: workspace-data
     basePath: /srv/paseo/worktrees
     subPath: worktrees
   repository:
     claimName: workspace-data
     basePath: /srv/paseo/repos
     subPath: repos
   ```

   ```sh
   kubectl -n "$BACKEND_NAMESPACE" get pvc workspace-data -o wide
   ```

2. Using an operator identity authorized to impersonate the controller
   ServiceAccount, check the existing chart permissions.

   ```sh
   CONTROLLER_ID="system:serviceaccount:${BACKEND_NAMESPACE}:${CONTROLLER_SERVICE_ACCOUNT}"
   for verb in get list create delete; do
     kubectl -n "$BACKEND_NAMESPACE" --as "$CONTROLLER_ID" auth can-i "$verb" pods
   done
   for verb in get create; do
     kubectl -n "$BACKEND_NAMESPACE" --as "$CONTROLLER_ID" auth can-i "$verb" pods --subresource=exec
   done
   ```

3. Prepare a manifest matching the release's generated Pod, including its
   identity labels, owner reference, image digests, volumes and workspace
   paths. Use an unused sandbox name. Include the Git mount in the main
   container for a linked worktree. For Docker, prepare a second manifest
   with a disallowed claim or image. The intended request must be accepted
   and the changed request must be rejected by admission.

   ```sh
   kubectl -n "$BACKEND_NAMESPACE" --as "$CONTROLLER_ID" create --dry-run=server -f intended-pod.yaml
   kubectl -n "$BACKEND_NAMESPACE" --as "$CONTROLLER_ID" create --dry-run=server -f denied-pod.yaml
   ```

4. Ask the host operator to repeat admission verification for the translated
   Pod when a virtual cluster syncs it to a host cluster. Server-side dry-run
   checks authorization and admission. Claim inspection and storage
   verification cover separate dependencies. Runtime startup also depends
   on scheduling, image pulls, and successful mounts.

Operators use their own credentials for claim inspection and impersonation.
The chart's existing permissions cover the controller's lifecycle operations.
Paseo displays the controller's permission or Pod rejection guidance during
launch. Administrators can use their cluster's audit records for exact
policy and identity details.

### Install Gateway and backends

1. Prepare shared storage in the backend namespaces and a dedicated, retained ReadWriteOncePod PVC in the Gateway namespace. Create the external Gateway serving TLS Secret for the hostname the daemon uses. A private route such as TLS passthrough must preserve bidirectional HTTP/2 and allow long-lived streams.
2. Install cert-manager for managed internal TLS. Set `internalTLS.issuerName` to the same dedicated private ClusterIssuer name in every release. The Gateway release can create the issuer and its root with `internalTLS.bootstrap: true`. Its prerequisite is access to cert-manager's cluster resource namespace (default `cert-manager`) and to ClusterIssuers. Restrict issuance through the private issuer to this installation's operators and namespaces. In a shared cluster, use a managed issuer with issuance policy that reserves the Gateway DNS identity. Any client certificate issued with that identity by a trusted CA can act as the Gateway.
3. Copy [the shared installation values](../config/installation-values.example.yaml) to `values.yaml`. Edit shared settings once and update each release under `releases.gateway`, `releases.standard` and, if enabled, `releases.docker`. Update the image and volume mappings, Service HTTPS names, Gateway serving Secret, and state claim. Use the same dedicated DNS SAN for `gateway.clientIdentity` and each matching backend principal's `gatewayIdentity`. Use one stable backend principal per Gateway principal per backend. Map each principal's allowed aliases with `gateway.principals.<name>.profiles` and map the backend IDs to stable principal names with `backendPrincipals`. Grant only the matching backend profiles in each release's `controller.principals` section.
4. Generate one token per Paseo daemon. Place the raw token in a daemon-readable file, and set its digest as `gateway.principals.<name>.tokenSha256`. Grant `standard` and add `docker` only for authorized daemons. For a Standard-only installation, omit the Docker alias, backend and grants from the Gateway values.

   ```sh
   # Run as the daemon OS user with TOKEN_FILE set to a new absolute path.
   (umask 077; set -C; openssl rand -hex 32 > "$TOKEN_FILE") &&
     tr -d '\n' < "$TOKEN_FILE" | sha256sum
   ```

5. From the release checkout, install each release with [the Helm helper](../scripts/helm-installation), which uses Mike Farah yq v4 to pass only the selected settings to Helm. The Gateway bootstraps the issuer before the controllers request their serving certificates. Keep release names and backend IDs stable.

   ```sh
   chart=https://github.com/lerenn/paseo-kubernetes-sandboxes/releases/download/v0.6.12/paseo-sandbox-controller-0.6.12.tgz
   scripts/helm-installation values.yaml gateway upgrade --install gateway "$chart" --version 0.6.12 -n paseo --wait
   scripts/helm-installation values.yaml standard upgrade --install standard "$chart" --version 0.6.12 -n standard --wait
   scripts/helm-installation values.yaml docker upgrade --install docker "$chart" --version 0.6.12 -n docker --wait
   ```

   For Argo or other GitOps renderers, run `scripts/helm-installation values.yaml <component>` to emit that component’s normal Helm values. Existing per-release Helm overrides still work. Backend values use `controller.profiles`, `controller.principals`, `controller.resources` and `controller.tlsSecretName`. The corresponding legacy root keys are fallback inputs. When you supply a controller map, it takes precedence over the whole legacy map.

   The release archive works without registry credentials. The chart also publishes to `oci://ghcr.io/lerenn/paseo-kubernetes-sandboxes/charts/paseo-sandbox-controller` for OCI-based deployment.

   For a source build, use `charts/paseo-sandbox-controller` and set `image` to your build. Set `imagePullSecrets` for namespaces that need private registry access.

For image pulls, set `imagePullSecrets` for chart deployments and `controller.profiles.<id>.podSpec.imagePullSecrets` for workspaces. Each entry references an existing registry Secret by `name` in the namespace where the Pod runs. Use your secret manager to provision credentials and distribute only the Secret names in values.

The Gateway uses a dedicated internal client certificate. Controllers verify its CA and configured DNS SAN before accepting the asserted backend principal, and the Gateway verifies the CA and hostname of each controller. Cert-manager issues 24-hour serving and client certificates, renews them with eight hours remaining and rotates their keys. The Gateway reads new client material on each connection, and the servers reload mounted TLS material for new connections. The bootstrapped root is renewed with the same trust key. For a root key rollover, use operator-managed overlapping CA bundles and renew leaves under the replacement issuer before removing the old CA.

With externally managed PKI, supply the Gateway client Secret through `gateway.credentialsSecretName` with `tls.crt`, `tls.key` and backend trust `ca.crt`. Set `gateway.backends.<id>.caFile` when a backend needs a different CA key in that Secret. For each controller, provide a serving `controller.tlsSecretName` and a `controller.gatewayClientCASecretName` containing the client CA at `ca.crt`. The Gateway serving Secret is separate and may use a publicly trusted certificate such as Let's Encrypt. Backend servers and client certificates use private trust.

From the daemon network verify Gateway HTTPS and authenticated HTTP/2 profile discovery. Expect HTTP 200 and each alias granted to that daemon. Use `--cacert` with a private Gateway serving CA.

```sh
curl --fail --http2 --write-out '\nHTTP/%{http_version}\n' \
  --header @gateway-auth-header.txt \
  https://sandbox.example.internal/v1/gateway/profiles
```

Create `gateway-auth-header.txt` with mode 0600 and the line `Authorization: Bearer <gateway token>`. Remove it after verification. A Standard-only credential should see only `standard`; a dual-profile credential should see `standard` and `docker`. Rotate a Paseo token with a Gateway values update and replacement daemon token file at the same path. Keep Gateway and backend principal names to retain ownership.

### Paseo MCP tools in sandboxes

On each Standard or Docker backend that should reach its Paseo daemon, configure a private
HTTPS route to the password-protected daemon's agent MCP endpoint. The HTTPS hostname must match the certificate
and the frontend must forward `/mcp/agents`, the query string and the Authorization header
to Paseo. If the frontend preserves its public-facing Host header, allow that hostname in
Paseo's HTTP host configuration. Limit network access to the intended daemon and private frontend.
Use this configuration only where the sandbox workloads are trusted to hold the daemon's
existing shared MCP capability and caller semantics.

For each backend release, create an existing Secret in its namespace with
the upstream trust bundle in `ca.crt`, then configure these Helm values.

```yaml
controller:
  mcpRelay:
    upstreamURL: https://paseo-mcp.example.internal/mcp/agents
    caSecretName: paseo-mcp-ca
```

Configuring both settings enables the relay on all profiles on that backend. Set
`controller.profiles.<id>.mcpRelayEnabled: false` to opt out of a specific profile.
Leaving both settings empty preserves the existing profiles and pod shape on upgrade.

The relay uses the controller image and listens at `127.0.0.1:6767` inside each
workspace and standby pod, including claimable trusted Standard standby pods. It accepts only
`/mcp/agents` and streams MCP requests and responses. Paseo still authenticates requests
and uses the caller ID supplied by its existing provider configuration. The relay
requires no new token or provider configuration. A pod becomes Ready when a probe
through the relay reaches the verified upstream and gets Paseo's expected HTTP 401
for an unauthenticated request.

Pause launches, verify the private route and trust bundle, and stop affected sandboxes
before enabling or changing the relay. In a Docker guest, render the new Deny policy
with the digest-pinned controller, workspace and Docker images, then follow the
[guard migration procedure](#optional-docker-profile-for-trusted-workspaces) for the updated pod shape before
resuming launches. Test Ready status and a Paseo tool call in a fresh Claude and Codex
agent. To roll back the feature, pause launches, stop affected sandboxes, remove the
relay values, and reconcile the matching Docker policy and backend before relaunching.

### Lifecycle

The controller names and owns sandbox pods per release, principal and workspace. It deletes a pod when the workspace is archived or stopped. An idle pod is eligible for deletion after the profile's `idleMinutes` interval, measured from its last launch or command completion. Open terminals and active commands keep the pod alive. Set `idleMinutes: 0` to retain idle pods until explicitly deleted. The controller scans once a minute and restarts the idle clock on rollout. Deleting the Helm release's Service also garbage-collects its sandbox pods. PersistentVolumeClaims pre-exist the chart and retain the worktrees.

Set `gateway.backends.<id>.clusterDisplayName` in the shared installation values to show that backend’s cluster in the Execution picker. Backends in the same cluster can share a name. The picker shows “Runs on a Kubernetes cluster” if the Gateway does not supply a name.

## Paseo user setup

1. Install on the daemon running Paseo 0.18.0 or later and Node.js 22 or later with `paseo plugin install git:lerenn/paseo-kubernetes-sandboxes:plugin --ref v0.6.12`.
2. Open **Kubernetes Sandbox → Gateway → Set up Gateway**. Enter the administrator's HTTPS URL and absolute token file path as seen from the daemon. Enter a CA file path if the Gateway uses a private CA. Select **Check connection**, then **Save Gateway**.
3. In **New workspace**, choose the host and open **Execution**. Select **Local** where permitted, or choose a Gateway profile from the selected host. Choose **Docker** explicitly for workspaces that need its privileged container. The selected profile applies before setup or the first agent starts.
4. To route an existing workspace, open **Kubernetes Sandbox → Workspaces** and save a profile. If the first agent failed, return to the same workspace draft and retry after the profile is saved. **Refresh status** shows the pod state. To change profiles, stop the sandbox and wait for **No sandbox**. A stop ends running sessions and discards ephemeral state. Shared files remain on the volume. Reopen agents and terminals to use the new route.

Assigned workspace launches require the saved Gateway and its profile grant. To require a profile on new workspace launches, enable **Require a sandbox profile** in the Gateway tab.

### Upgrade from direct connections

1. Keep both backend release names, namespaces, Services, storage and existing principal names. Back up the existing plugin configuration and inventory its workspace-to-profile assignments. Configure exact aliases and privilege for those assignments in Gateway. The Standard and Docker aliases are `standard` and `docker`.
2. Keep the current plugin installed while staging the new Gateway and backends. For a short overlap, set `controller.allowDirectMigration: true` and keep the old `tokenSha256` grants alongside the Gateway identities. Keep the old serving certificate trusted by the old plugin for this step. With Helm, `controller.retainLegacyServingTLS: true` can retain a chart-generated Secret from the live release. With Argo, reference a separately managed copy of that Secret, and mount the corresponding backend serving CA with `gateway.backendTrustSecretName` and use `gateway.backends.<id>.caFile: /backend-trust/<key>`. The managed path can issue backend client trust material while the existing controller serving Secret remains in use. You can also drain first using the old releases, then deploy the new backend serving certificates and Gateway together during the maintenance window.
3. Verify both scoped profiles through the Gateway from the daemon network and confirm HTTP/2. Pause new sandbox launches and stop old sandboxes with the old plugin. Wait for them to disappear before changing routes. Existing sessions must be reopened after the cutover. Shared worktree data remains available.
4. Upgrade the existing plugin installation in place so it can read its existing host settings. Keep the staged direct routes available for rollback during the cutover window. Go to **Gateway → Migrate to Gateway**, enter the verified Gateway URL and token paths, then select **Migrate saved assignments**. The operation keeps every workspace ID and profile alias, and checks each assigned profile's privilege and grant before saving. Pending assignments still need a profile before launch. If the migration fails, fix the Gateway grants or aliases and retry with the settings still intact.
5. Check **Workspaces** and **Profiles** after saving to verify that the assignments and scopes match the inventory. Once all migrated daemons use the Gateway and any remaining direct streams have drained, remove direct routes and legacy token digests, and turn off `controller.allowDirectMigration`. Verify the Gateway still returns the expected profiles. A rollback to direct connections requires restoring both the previous plugin version and backed-up host settings and infrastructure as a pair.

For pre-0.5 clone-mode workspaces, preserve pod-local changes and move the checkout to shared storage before enabling launches. Inventory earlier pods, RBAC, SSH Secrets and per-sandbox PVCs before removal.
