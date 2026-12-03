import { IncompatibleSandboxApi, negotiateSandboxApi, refusal, sandboxApiHeader, sandboxApiSupported, sandboxApiSupportedHeader } from "./sandbox-api.mjs";
import { directorySyncMode, storageMount, sessionControllerUID, sessionFinalizer, sessionMappings, sessionStorageRoot, sessionStorage, sessionWriterStopped } from "./session-storage.mjs";
import { readFileSync } from "node:fs";
import { createSecureServer } from "node:http2";
import { kubeOpener, serveExec } from "./exec.mjs";
import { inCluster, kubeClient, KubernetesError, sandboxOperationError } from "./kubernetes.mjs";
import { createPolicy, podStalenessReason, requireMcpRelay, sandboxName, sandboxPodRevision } from "./policy.mjs";
import { readTLS, reloadTLS } from "./tls.mjs";
import { createMountSelections, MountUpdateError } from "./profile-mounts.mjs";
import { buildPod, keptEnvironmentFor, label, managedBy, mountedSubmodules, requiredProfileMounts, sameGitAdmin } from "./pod.mjs";
import { createCrashTracker, describeFailure, podFailure } from "./crash.mjs";
import { claimOrCold, createReporter, createWarmPool, createWithSlot, strandedClaims } from "./warm-pool.mjs";
import { slotWorkspace, stuckMessage, stuckTerminatingSeconds } from "./fencing.mjs";
import { createStaleReplacementQueue, staleHandoffComplete } from "./rolling-replacement.mjs";

const config = JSON.parse(readFileSync(process.env.CONTROLLER_CONFIG, "utf8"));
requireMcpRelay(config.profiles);
const policy = createPolicy(config);
const namespace = process.env.SANDBOX_NAMESPACE;
const connection = inCluster();
const kube = kubeClient({ namespace, connection });
const openExec = kubeOpener(connection);
const serviceName = process.env.CONTROLLER_SERVICE;
const selector = `${label.managed}=${managedBy},${label.instance}=${serviceName}`;
const service = await kube.getService(serviceName);
const owner = { apiVersion: "v1", kind: "Service", name: serviceName, uid: service.metadata.uid };

const locks = new Map();
async function withSandbox(name, fn) {
  const previous = locks.get(name);
  let unlock;
  const next = new Promise((resolve) => { unlock = resolve; });
  locks.set(name, next);
  await previous;
  try {
    return await fn();
  } finally {
    if (locks.get(name) === next) locks.delete(name);
    unlock();
  }
}

function owns(pod, principal) {
  const { labels = {}, ownerReferences = [] } = pod.metadata;
  return labels[label.managed] === managedBy && labels[label.instance] === serviceName &&
    labels[label.principal] === principal && ownerReferences.some(({ uid }) => uid === owner.uid);
}

const mountConfigMap = process.env.MOUNT_SELECTIONS_CONFIG_MAP;
let mountRecord;
const mounts = await createMountSelections({
  policy,
  async load() {
    if (!mountConfigMap) return {};
    mountRecord = await kube.getConfigMap(mountConfigMap);
    return JSON.parse(mountRecord.data?.["selections.json"] ?? "{}");
  },
  async save(next) {
    if (!mountConfigMap) throw new MountUpdateError(503, "Mount settings storage is unavailable.");
    mountRecord = await kube.saveConfigMapData(mountRecord, { "selections.json": JSON.stringify(next) });
  },
});
const persistenceProfiles = Object.values(config.profiles).map(({ sessionPersistence }) => sessionPersistence);
if (persistenceProfiles.some((profile) => !profile?.harnesses.claude || !profile.harnesses.codex)) {
  throw new Error("Every backend profile requires durable Claude and Codex session storage. Upgrade the backend configuration.");
}
const [{ claimName, gid }] = persistenceProfiles;
if (persistenceProfiles.some((profile) => profile.claimName !== claimName || profile.gid !== gid)) {
  throw new Error("Profiles on the same controller must share session storage and GID.");
}
const storageMountInfo = storageMount(readFileSync("/proc/self/mountinfo", "utf8"), sessionStorageRoot);
if (!storageMountInfo) {
  throw new Error("Mount the durable session PVC at " + sessionStorageRoot + " before starting the controller.");
}
const directorySync = directorySyncMode(storageMountInfo, {
  nfsSyncExport: process.env.SESSION_STORAGE_NFS_SYNC_EXPORT === "true",
});
console.log("Session storage", storageMountInfo.fsType, "uses directory sync mode", directorySync + ".");
const storage = await sessionStorage(sessionStorageRoot, { uid: sessionControllerUID, gid, directorySync });
// Why pods are discarded, skipped or deleted: a JSON log line each, and a Normal Event on the pod, or on
// this controller's Deployment for a cold start (kubectl get events).
const report = createReporter({
  log: (line) => console.log(line),
  event: (pod, reason, message, type = "Normal") => kube.createEvent(
    pod ?? { apiVersion: "apps/v1", kind: "Deployment", metadata: { name: serviceName } }, reason, message, type),
});
// Workspace pods that died (OOMKilled, evicted, a container that exited), and the crash-loop guard.
const crashes = createCrashTracker();
const staleReplacements = createStaleReplacementQueue(storage.rollingHandoff);
const rollAssignments = Boolean(sandboxPodRevision());

// A dead workspace pod: report it once, then delete it so the next launch replaces it, unless it was
// itself a replacement that died within the crash-loop window. Run inside withSandbox(workspace).
// Returns the failure and whether it was replaced, or undefined when the pod is alive.
async function retireDead(pod, workspace) {
  const failure = podFailure(pod);
  if (!failure) return undefined;
  const decision = crashes.died(workspace, pod.metadata.uid, failure);
  if (decision === "looped") {
    if (!reportedFailures.has(pod.metadata.uid)) {
      report.pod(pod, "pod-failed", `${describeFailure(failure)}; crashed again soon after a restart, so it is kept`, "failed");
      reportedFailures.add(pod.metadata.uid);
    }
    return { failure, replaced: false };
  }
  // The session-writer finalizer hand-off is the normal one: main is not running, so retirement is quick.
  try {
    if (await kube.deletePod(pod) !== null) report.pod(pod, "pod-failed", describeFailure(failure), "failed");
  } catch (error) {
    // The name now belongs to a newer pod (UID precondition): this one is already gone.
    if (!(error instanceof KubernetesError) || error.status !== 409) throw error;
  }
  return { failure, replaced: true };
}
const reportedFailures = new Set();

function staleAssignment(pod, workspace, principal) {
  const profileName = pod.metadata.annotations?.["paseo.dev/profile"];
  const profile = policy.profileFor(principal, profileName);
  const reason = profile && podStalenessReason(pod, profile);
  return reason && { workspace, principal, podName: pod.metadata.name, podUid: pod.metadata.uid, reason };
}

function keepsServing(item, pod) {
  return activity.get(item.workspace)?.active > 0 && (item.reason !== "ProfileChanged" ||
    policy.profileChange(pod.metadata.annotations?.["paseo.dev/profile"]) === "graceful");
}

// Runs inside withSandbox(workspace). Never wait on the finalizer with that lock held.
async function advanceStaleReplacement(item, handoff, launch = false) {
  const { workspace, podName, podUid, principal, reason } = item;
  const current = await kube.getPod(podName);
  const failure = { reason };
  if (current?.metadata.uid !== podUid || current.metadata.deletionTimestamp) {
    if (!handoff.started) return { refresh: true };
    crashes.replacing(workspace, podUid, failure);
    const retired = await staleHandoffComplete(item, current, storage);
    return { failure, retiring: true, pending: !retired };
  }
  // Recheck the assignment under its workspace lock. A persisted handoff is already committed to
  // this UID, including if that controller was interrupted after persisting it and before DELETE.
  if (!owns(current, principal)) return handoff.started ? { pending: true } : { refresh: true };
  const stale = staleAssignment(current, workspace, principal);
  if (!handoff.started && stale?.reason !== reason) return { refresh: true };
  const immediate = launch && reason === "ProfileChanged" &&
    policy.profileChange(current.metadata.annotations?.["paseo.dev/profile"]) === "immediate";
  if (!immediate && activity.get(workspace)?.active > 0) {
    return { failure, retry: true, serving: !handoff.started && keepsServing(item, current) };
  }
  await handoff.begin();
  try {
    if (await kube.deletePod(current) !== null) {
      report.pod(current, reason === "ProfileChanged" ? "profile-changed" : "controller-updated", undefined, "deleted");
    }
  } catch (error) {
    if (!(error instanceof KubernetesError) || error.status !== 409) throw error;
  }
  crashes.replacing(workspace, podUid, failure);
  return { failure, retiring: true, pending: true };
}

// Assigned pods from older profile settings or an older release retire when idle. Only an explicit
// profileChange: immediate may interrupt an active exec, and only on a launch request.
async function retireStale(pod, workspace, principal, launch = false) {
  if (!pod || pod.metadata.deletionTimestamp) return undefined;
  const item = staleAssignment(pod, workspace, principal);
  if (!item) return undefined;
  staleReplacements.enqueue(item);
  if (keepsServing(item, pod)) return { serving: true };
  const result = await staleReplacements.run(workspace, (queued, handoff) => advanceStaleReplacement(queued, handoff, launch));
  return result.result ?? { pending: true };
}

async function drainStaleReplacements() {
  for (;;) {
    const result = await staleReplacements.runNext((item, handoff) => withSandbox(item.workspace,
      () => advanceStaleReplacement(item, handoff)), ({ workspace }) => !(activity.get(workspace)?.active > 0));
    if (result.state !== "processed" || result.result?.pending || result.result?.retry) return;
  }
}
const warmPool = createWarmPool({ kube, owner, selector, owns, storage, effectiveMounts: mounts.effective, report });
const hasWarmPools = Object.values(config.profiles).some((profile) => profile.warmPoolCount > 0);

// Activity of each sandbox, in memory: a sandbox with no running command for its profile's idle time is deleted.
const activity = new Map();
const touch = (name, delta = 0) => {
  const entry = activity.get(name) ?? { active: 0, last: Date.now() };
  entry.active = Math.max(0, entry.active + delta);
  entry.last = Date.now();
  activity.set(name, entry);
  return entry;
};
async function sweep() {
  const names = new Set();
  const pods = [];
  for await (const pod of kube.listPods(selector)) pods.push(pod);
  const stranded = new Set(strandedClaims(pods));
  for (const pod of pods) alertStuck(pod);
  for (const uid of stuckEvents.keys()) if (!pods.some(({ metadata }) => metadata.uid === uid)) stuckEvents.delete(uid);
  for (const pod of pods) {
    if (pod.metadata.labels?.[label.pool] && !pod.metadata.labels?.[label.assignment]) continue;
    if (stranded.has(pod)) {
      const assignment = pod.metadata.labels[label.assignment];
      await withSandbox(assignment, async () => {
        if (!owns(pod, pod.metadata.labels?.[label.principal])) return;
        // A pod already gone (404) was deleted by someone else: not reported.
        if (await kube.deletePod(pod) !== null) report.pod(pod, "stranded-claim", `workspace pod ${assignment}`, "deleted");
      });
      continue;
    }
    const name = pod.metadata.labels?.[label.assignment] ?? pod.metadata.name;
    names.add(name);
    await withSandbox(name, async () => {
      if (!owns(pod, pod.metadata.labels?.[label.principal])) return;
      // The list is a snapshot; a launch may have handled this pod since.
      const fresh = podFailure(pod) ? await kube.getPod(pod.metadata.name) : pod;
      if (!fresh || fresh.metadata.uid !== pod.metadata.uid || fresh.metadata.deletionTimestamp) return;
      // A replaced pod is gone; a kept crash-looping pod still idles out.
      const dead = await retireDead(fresh, name);
      if (dead?.replaced) {
        staleReplacements.remove(name);
        return;
      }
      const item = rollAssignments && !dead && staleAssignment(fresh, name, fresh.metadata.labels?.[label.principal]);
      if (item) staleReplacements.enqueue(item);
      else staleReplacements.remove(name);
      if (!activity.has(name)) touch(name);
      const idle = policy.idleMs(pod.metadata.annotations?.["paseo.dev/profile"]);
      const entry = activity.get(name);
      if (idle && !pod.metadata.deletionTimestamp && !entry.active && Date.now() - entry.last >= idle) {
        // Stale pods use the serialized replacement path below, which performs the session-writer
        // hand-off one workspace at a time. Do not let the idle timeout bypass that queue.
        if (!item) {
          if (await kube.deletePod(pod) !== null) report.pod(pod, "idle-timeout", `${Math.round(idle / 60_000)} min`, "deleted");
          activity.delete(name);
          // A kept crash-looping pod that idled out is gone like a stop: the next launch starts fresh.
          if (dead) crashes.clear(name);
        }
      }
    });
  }
  await drainStaleReplacements();
  for (const name of activity.keys()) if (!names.has(name) && !activity.get(name).active) activity.delete(name);
  crashes.prune();
  const uids = new Set(pods.map(({ metadata }) => metadata.uid));
  for (const uid of reportedFailures) if (!uids.has(uid)) reportedFailures.delete(uid);
}

function status(pod) {
  const stuck = pod && stuckTerminatingSeconds(pod);
  return pod && {
    profile: pod.metadata.annotations["paseo.dev/profile"],
    phase: pod.status?.phase ?? "Pending",
    ready: pod.status?.conditions?.some(({ type, status }) => type === "Ready" && status === "True") ?? false,
    deleting: Boolean(pod.metadata.deletionTimestamp),
    // Which Git metadata the pod protects; absent from controllers before v0.8.10.
    ...("paseo.dev/git-layout" in pod.metadata.annotations && { gitLayout: pod.metadata.annotations["paseo.dev/git-layout"] }),
    // The submodules whose Git metadata it mounts writable (by module path under .git/modules); one added
    // later stays read-only in this pod.
    ...("paseo.dev/git-submodules" in pod.metadata.annotations && {
      gitSubmodules: mountedSubmodules(pod.metadata.annotations["paseo.dev/git-submodules"]),
    }),
    // An administrator must confirm the old writer is gone before this workspace can run again.
    ...(stuck !== undefined && { stuckTerminatingSeconds: stuck }),
  };
}

// Alerts about sandboxes whose session writer can't be confirmed stopped, without releasing them:
// a log line on every sweep and a Warning Event on the pod at most once an hour.
const stuckEvents = new Map();
function alertStuck(pod) {
  const seconds = stuckTerminatingSeconds(pod);
  if (seconds === undefined) return;
  const message = stuckMessage(pod, seconds);
  console.warn(message);
  const last = stuckEvents.get(pod.metadata.uid) ?? 0;
  if (Date.now() - last < 60 * 60_000) return;
  // Mark the attempt so a slow API is called once per sweep; a failed event is retried next sweep.
  stuckEvents.set(pod.metadata.uid, Date.now());
  kube.createEvent(pod, "SessionWriterUnconfirmed", message).catch((error) => {
    stuckEvents.set(pod.metadata.uid, last);
    console.error("Could not record the stuck sandbox event.", error.message);
  });
}

async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 32_768) throw new Error("Request body is too large.");
    chunks.push(chunk);
  }
  const body = JSON.parse(Buffer.concat(chunks).toString());
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Expected a JSON object.");
  return body;
}

function send(response, status, body) {
  if (response.destroyed) return;
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

const tlsOptions = () => ({
  ...readTLS("/tls"),
  ca: readFileSync(process.env.GATEWAY_CLIENT_CA_FILE),
  requestCert: true,
  rejectUnauthorized: config.allowDirect !== true,
  minVersion: "TLSv1.2",
});
const server = createSecureServer({ ...tlsOptions(), allowHTTP1: true }, async (request, response) => {
  const path = request.url;
  response.setHeader(sandboxApiSupportedHeader, sandboxApiSupported);
  if (request.method === "GET" && path === "/healthz") return send(response, 200, { ok: true, type: "controller" });
  // Serve the level the Gateway's request is written in and echo it on every response, including
  // command streams. Refuse before acting otherwise.
  const served = negotiateSandboxApi(request.headers[sandboxApiHeader]);
  if (served === undefined) {
    const error = new IncompatibleSandboxApi("Gateway", request.headers[sandboxApiHeader], "controller");
    console.error(error.message);
    return send(response, 409, refusal(error));
  }
  response.setHeader(sandboxApiHeader, String(served));
  const asserted = request.headers["x-paseo-backend-principal"];
  const principal = asserted === undefined
    ? policy.authenticateDirect(request.headers.authorization)
    : policy.authenticateGateway(request.socket, asserted);
  if (!principal) return send(response, 401, { error: "Authentication required." });
  if (request.method === "GET" && path === "/v1/profiles") {
    return send(response, 200, { profiles: policy.profilesFor(principal) });
  }

  const mountProfile = /^\/v1\/profiles\/([a-z0-9-]{1,63})\/mounts$/.exec(path)?.[1];
  if (mountProfile && ["GET", "PUT"].includes(request.method)) {
    const profile = policy.profileFor(principal, mountProfile);
    if (!profile) return send(response, 403, { error: "Profile is unavailable for this credential." });
    try {
      if (request.method === "PUT") {
        let input;
        try { input = await readBody(request); } catch {
          return send(response, 400, { error: "Invalid mount request." });
        }
        await warmPool.withProfile(principal, mountProfile, () => mounts.set(principal, mountProfile, input));
      }
      return send(response, 200, {
        required: requiredProfileMounts(profile),
        optional: mounts.available(principal, mountProfile),
        editable: Boolean(mountConfigMap) && policy.canEditMounts(principal, mountProfile),
        warm: profile.warmPoolCount > 0,
      });
    } catch (error) {
      if (error instanceof MountUpdateError) return send(response, error.status, { error: error.message });
      console.error("Mount settings failed.", error.message);
      return send(response, 503, { error: "Could not read or save profile mounts." });
    }
  }

  if (request.method === "PUT" && path === "/v1/warm-pool") {
    try {
      const { profile: profileName, reservations, credentialRevision, ssh } = await readBody(request);
      const profile = policy.profileFor(principal, profileName);
      if (!(profile?.warmPoolCount > 0)) {
        return send(response, 403, { error: "Warm pool is unavailable for this credential." });
      }
      return send(response, 200, {
        reservations: await warmPool.publish(principal, profileName, profile, reservations, credentialRevision, ssh),
      });
    } catch (error) {
      if (error instanceof KubernetesError) {
        console.error("Warm pool reconciliation failed.", error.message);
        return send(response, 503, { error: "Could not reconcile the warm pool." });
      }
      return send(response, 400, { error: error.message });
    }
  }

  const route = /^\/v1\/sandboxes\/([^/?#]{1,2400})(\/exec)?$/.exec(path);
  let workspace;
  try { workspace = decodeURIComponent(route?.[1] ?? ""); } catch {}
  if (workspace?.length > 200 || workspace?.includes("\0")) workspace = undefined;
  const exec = Boolean(route?.[2]);
  if (!workspace || (exec ? request.method !== "POST" : !["GET", "PUT", "DELETE"].includes(request.method))) {
    return send(response, 404, { error: "Unknown endpoint." });
  }

  const name = sandboxName(principal, workspace, serviceName);
  try {
    let desired;
    let body;
    let desiredProfile;
    if (request.method === "PUT") {
      try {
        body = await readBody(request);
        const profile = policy.profileFor(principal, body.profile);
        if (!profile) return send(response, 403, { error: "Profile is unavailable for this credential." });
        if (body.privileged !== undefined && body.privileged !== Boolean(profile.docker?.enabled)) {
          return send(response, 409, { error: "Sandbox profile privilege changed. Select the profile again in Paseo." });
        }
        if (body.credentialRevision !== undefined && !/^[a-f0-9]{64}$/.test(body.credentialRevision)) {
          return send(response, 400, { error: "Invalid provider revision." });
        }
        desiredProfile = profile;
        desired = buildPod(name, principal, body.profile, profile, body, owner);
      } catch (error) {
        if (/Git layout|submodule repositories/.test(error?.message)) return send(response, 400, { error: error.message });
        return send(response, 400, { error: "Invalid shared-worktree request. Check the profile's volume paths." });
      }
    }

    await withSandbox(name, async () => {
      if (exec && response.destroyed) return;
      const podByName = await kube.getPod(name);
      let pod = podByName ?? await warmPool.assigned(principal, name);
      if (pod && !owns(pod, principal)) {
        return send(response, 409, { error: "Sandbox name is already in use." });
      }
      if (pod && !policy.profileFor(principal, status(pod).profile)) {
        return send(response, 403, { error: "Profile access has been removed." });
      }
      if (exec) {
        if (request.httpVersionMajor !== 2) return send(response, 505, { error: "Command streaming requires HTTP/2." });
        const sandbox = status(pod);
        const failure = podFailure(pod);
        if (failure) {
          return send(response, 409, { error: crashes.loopMessage(name, pod.metadata.uid) ?? `Sandbox pod failed: ${describeFailure(failure)}. Launch again to restart it.` });
        }
        if (!sandbox?.ready || sandbox.deleting) return send(response, 409, { error: "Sandbox is not ready." });
        const expectedProfile = request.headers["x-paseo-sandbox-profile"];
        if (expectedProfile !== undefined && expectedProfile !== sandbox.profile) {
          return send(response, 409, { error: "Sandbox profile changed. Reopen the session in Paseo." });
        }
        const profile = policy.profileFor(principal, sandbox.profile);
        if (!profile) return send(response, 403, { error: "Profile access has been removed." });
        const expectedPrivilege = request.headers["x-paseo-sandbox-privileged"];
        if (expectedPrivilege !== undefined && expectedPrivilege !== String(Boolean(profile.docker?.enabled))) {
          return send(response, 409, { error: "Sandbox profile privilege changed. Reopen the session in Paseo." });
        }
        const staleReason = podStalenessReason(pod, profile);
        if (staleReason) {
          // A stale release keeps serving until idle. An explicitly immediate profile change refuses
          // new commands while a replacement is requested, but cannot be triggered by GET/status.
          const item = { workspace: name, reason: staleReason };
          if (!keepsServing(item, pod) || await staleReplacements.handoffFor(name)) {
            return send(response, 409, { error: "Sandbox settings or release changed. Launch again to refresh the sandbox." });
          }
        }
        if (response.destroyed) return;
        const mappings = sessionMappings(profile.sessionPersistence);
        await storage.activate(pod.metadata.name, name, mappings);
        touch(name, 1);
        response.once("close", () => {
          const entry = touch(name, -1);
          if (entry.active === 0 && staleReplacements.has(name)) {
            void drainStaleReplacements().catch((error) => console.error("Sandbox replacement failed.", error.message));
          }
        });
        return serveExec(request, response, {
          root: pod.metadata.annotations["paseo.dev/worktree"], namespace, pod: pod.metadata.name, open: openExec,
          // The sandbox's own values win over what the client forwards.
          // The sandbox's own values win over what the launch forwards: Docker's endpoint, and every Git
          // variable it relies on or that the pod sets (composed GIT_CONFIG_* entries, ssh commands).
          keepEnvironment: [...(profile.docker?.enabled ? ["DOCKER_HOST", "DOCKER_CONTEXT"] : []), ...keptEnvironmentFor(pod)],
          sessions: { mappings, workspace: name },
        });
      }
      if (request.method === "GET") {
        // A dead pod is handled as soon as anyone looks, so the daemon can tell at once why an agent's
        // turn ended, and the next launch replaces it without waiting for the sweep.
        if (pod && owns(pod, principal)) {
          // A crash-looping pod kept for inspection stays, whatever its profile.
          const dead = await retireDead(pod, name);
          if (dead?.replaced || (!dead && (await retireStale(pod, name, principal))?.retiring)) pod = await kube.getPod(pod.metadata.name);
        }
        const lastFailure = crashes.last(name);
        return send(response, 200, { sandbox: status(pod), ...(lastFailure && { lastFailure }) });
      }
      if (request.method === "DELETE") {
        if (pod) {
          // Stopping a pod that is already terminating (a second stop, or after the idle sweep) is not a new delete.
          const deleted = await kube.deletePod(pod);
          if (deleted !== null && !pod.metadata.deletionTimestamp) report.pod(pod, "deleted-by-request", undefined, "deleted");
        }
        // Stopping clears the crash-loop guard: the next launch starts fresh.
        crashes.clear(name);
        return send(response, 202, { sandbox: null });
      }
      // How this request started the sandbox, for the daemon's log: a claimed warm pod or a cold start,
      // and whether it replaces a pod that died.
      let start;
      if (pod) {
        const dead = await retireDead(pod, name);
        if (dead && !dead.replaced) return send(response, 409, { error: crashes.loopMessage(name), failure: dead.failure });
        if (dead) {
          // The old pod is retiring; the daemon keeps launching until its replacement is ready, and
          // is told about the failure here, once.
          crashes.told(name);
          return send(response, 200, { sandbox: { ...status(pod), deleting: true }, start: { replaced: dead.failure } });
        }
      }
      // Whether a pod serves this launch: same profile, paths and Git layout. A running sandbox keeps
      // the SSH files and submodule mounts it started with until it is relaunched; its settings revisions
      // are judged by retireStale; a claimed warm pod mounted its admin directory while it was parked.
      const revisionKeys = new Set(["paseo.dev/profile-revision", "paseo.dev/settings-revision", "paseo.dev/sandbox-pod-revision",
        "paseo.dev/ssh-files", "paseo.dev/git-submodules"]);
      const matchesDesired = (candidate) => owns(candidate, principal) &&
        Object.entries(desired.metadata.annotations).every(([key, value]) => revisionKeys.has(key) ||
          (key === "paseo.dev/git-admin" ? sameGitAdmin(candidate.metadata.annotations?.[key], value) : candidate.metadata.annotations?.[key] === value));
      // A pod being deleted (stopped, replaced): the daemon keeps launching until it is gone.
      if (pod && owns(pod, principal) && pod.metadata.deletionTimestamp) return send(response, 200, { sandbox: status(pod) });
      // Built from older profile settings: replaced like a dead pod once nothing runs in it. Only for this
      // same workspace: another profile or other paths still need a stop first.
      const stale = pod && matchesDesired(pod) ? await retireStale(pod, name, principal, true) : undefined;
      if (stale?.retiring) {
        crashes.told(name);
        return send(response, 200, { sandbox: { ...status(pod), deleting: true }, start: { replaced: stale.failure } });
      }
      // Older clients already poll a successful launch while its sandbox is not ready. Preserve that
      // protocol so a busy replacement never activates or returns the stale pod as Ready.
      if (stale && !stale.serving) {
        return send(response, 200, { sandbox: { ...status(pod), ready: false }, pending: "replacement" });
      }
      if (!pod) {
        if (await staleReplacements.handoffFor(name)) {
          const { result } = await staleReplacements.run(name, advanceStaleReplacement);
          if (!result?.retiring || result.pending) return send(response, 200, { sandbox: null, pending: "replacement" });
        }
        await storage.requireUnbound(name);
      }
      if (!pod && desiredProfile.warmPoolCount > 0) {
        pod = await claimOrCold(warmPool, principal, body.profile, name, { root: body.root, gitDir: body.gitDir, git: body.git, ssh: body.ssh },
          undefined, body.credentialRevision, (summary) => { start = { cold: summary }; });
        if (pod && !start) start = { warm: true };
      }
      if (!pod) {
        try {
          const optional = mounts.effective(principal, body.profile);
          pod = await createWithSlot(kube, storage, optional.length
            ? buildPod(name, principal, body.profile, desiredProfile, body, owner, undefined, optional)
            : desired);
        } catch (error) {
          if (!(error instanceof KubernetesError) || error.status !== 409) throw error;
          pod = await kube.getPod(name);
          if (!pod) throw error;
        }
      }
      if (owns(pod, principal) && !("paseo.dev/git-layout" in (pod.metadata.annotations ?? {}))) {
        return send(response, 409, { error: "This sandbox was started before Git metadata protection (v0.8.10). Stop it and launch again." });
      }
      if (!matchesDesired(pod)) {
        return send(response, 409, { error: "Remove the existing sandbox before changing its profile or workspace paths." });
      }
      if (!pod.metadata.deletionTimestamp) {
        await storage.activate(pod.metadata.name, name, sessionMappings(desiredProfile.sessionPersistence));
      }
      touch(name);
      // The first launch served by a new pod after a failure says what it replaced.
      const replaced = !pod.metadata.deletionTimestamp && crashes.replaced(name);
      if (replaced) start = { ...start, replaced };
      return send(response, 200, { sandbox: status(pod), ...(start && { start }) });
    });
  } catch (error) {
    console.error(error.message);
    const failure = sandboxOperationError(error);
    return send(response, failure.status, { error: failure.error });
  }
});
reloadTLS(server, tlsOptions);
server.listen(8443);
async function scheduleSweep() {
  try {
    await sweep();
  } catch (error) {
    console.error("Idle sweep failed.", error.message);
  }
  setTimeout(scheduleSweep, 60_000).unref();
}
void scheduleSweep();

async function schedulePools() {
  try {
    await warmPool.tick();
  } catch (error) {
    console.error("Warm pool reconciliation failed.", error.message);
  }
  setTimeout(schedulePools, hasWarmPools ? 1000 : 60_000).unref();
}
void schedulePools();

function canRetireStorage(pod) {
  return pod.metadata.deletionTimestamp && pod.metadata.finalizers?.includes(sessionFinalizer) &&
    ((pod.metadata.labels[label.pool] && !pod.metadata.labels[label.assignment]) || sessionWriterStopped(pod));
}


async function scheduleSessionRetirement() {
  try {
    const live = new Set();
    for await (const candidate of kube.listPods(selector)) {
      live.add(candidate.metadata.name);
      if (!canRetireStorage(candidate)) continue;
      const workspace = slotWorkspace(candidate);
      try {
        await withSandbox(workspace ?? candidate.metadata.name, async () => {
          const pod = await kube.getPod(candidate.metadata.name);
          if (!pod || pod.metadata.uid !== candidate.metadata.uid ||
              !owns(pod, pod.metadata.labels?.[label.principal]) ||
              !canRetireStorage(pod)) return;
          await storage.retire(pod.metadata.name, slotWorkspace(pod));
          await kube.removeFinalizer(pod, sessionFinalizer);
        });
      } catch (error) {
        console.error("Could not retire sandbox session storage:", candidate.metadata.name, error.message);
      }
    }
    // Advance the queue after normal finalization. A lingering Pod UID or old binding continues
    // to fence all other queued handoffs even when the DELETE request already succeeded.
    await drainStaleReplacements();
    // Only unbound slots can be reclaimed from API absence alone.
    for (const podName of await storage.unboundOrphans(live)) {
      try {
        await withSandbox(podName, async () => {
          if (await kube.getPod(podName) || storage.isCreating(podName)) return;
          await storage.retire(podName);
        });
      } catch (error) {
        console.error("Could not release orphaned session storage:", podName, error.message);
      }
    }
  } catch (error) {
    console.error("Session storage retirement failed.", error.message);
  }
  setTimeout(scheduleSessionRetirement, 1000).unref();
}
void scheduleSessionRetirement();
