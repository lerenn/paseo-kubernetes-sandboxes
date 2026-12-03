import { validateOptionalMounts } from "./profile-mounts.mjs";
import { knownSessionHarness, sessionControllerUID, sessionMappings, sessionMount, sessionVolume } from "./session-storage.mjs";
import { parseUpstream, relayShape } from "./mcp-relay.mjs";
import { validateSsh } from "./ssh.mjs";
import { composeGitEnvironment } from "./pod.mjs";
import { createHash, timingSafeEqual } from "node:crypto";
import { posix } from "node:path";

const identifier = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const digest = (value) => createHash("sha256").update(value).digest();

export function absolutePath(value) {
  return typeof value === "string" && value.length <= 4096 && value.startsWith("/") &&
    !value.includes("\0") && value === posix.normalize(value) && !value.endsWith("/");
}

export function volumeSubPath(volume, path) {
  if (!absolutePath(path)) throw new Error("Expected a normalized absolute workspace path.");
  const relative = posix.relative(volume.basePath, path);
  if (!relative || relative === ".." || relative.startsWith("../") || posix.isAbsolute(relative)) {
    throw new Error("Workspace path must be inside its configured volume base path.");
  }
  if (volume.pathDepth !== undefined && relative.split("/").length !== volume.pathDepth) {
    throw new Error("Workspace path must have the configured depth below its volume base path.");
  }
  return posix.join(volume.subPath ?? "", relative);
}

const relativePath = (value) => typeof value === "string" && value.length <= 4096 &&
  !value.includes("\0") && value.split("/").every((part) => part && part !== "." && part !== "..");
export const pathsOverlap = (a, b) => a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
const home = "/home/paseo";
const harnessRoots = [".claude", ".codex"];
// Provider files that hold refresh tokens, and the plugin's redacted mirror of every provider file.
// Mirrors plugin/server/provider-files.ts and the chart's sharedHome.providers preset.
export const credentialFiles = [".claude/.credentials.json", ".codex/auth.json"];
const credentialMirror = ".paseo-sandbox";
const mirroredFiles = [".claude/.credentials.json", ".claude/settings.json", ".codex/auth.json", ".codex/config.toml"]
  .map((file) => `${credentialMirror}/credentials/${file}`);
export const sharedHomeVolume = "shared-home";

export function validateVolume(volume) {
  if (!volume || !identifier.test(volume.claimName ?? "") || !absolutePath(volume.basePath)) {
    throw new Error("A volume requires a claim name and an absolute base path below /.");
  }
  const subPath = volume.subPath ?? "";
  if (subPath !== "" && !relativePath(subPath)) {
    throw new Error("Volume subPath must be a normalized relative directory.");
  }
  if (volume.pathDepth !== undefined && (!Number.isSafeInteger(volume.pathDepth) || volume.pathDepth < 1)) {
    throw new Error("Volume pathDepth must be a positive integer.");
  }
}

function validateSharedHome(profile) {
  const { sharedHome, worktree, repository, container, podSpec, sidecars } = profile;
  if (!sharedHome || typeof sharedHome.claimName !== "string" || !identifier.test(sharedHome.claimName) ||
      !Array.isArray(sharedHome.mounts) || !sharedHome.mounts.length || sharedHome.mounts.length > 32) {
    throw new Error("Shared home requires a claim name and 1 to 32 explicit mounts.");
  }
  if (worktree.pathDepth === undefined) throw new Error("Shared home requires a worktree pathDepth.");
  if (podSpec?.shareProcessNamespace) throw new Error("Shared home requires separate container process namespaces.");
  if (podSpec?.volumes?.some((volume) => volume.name === sharedHomeVolume ||
      volume.persistentVolumeClaim?.claimName === sharedHome.claimName)) {
    throw new Error("Shared home must use its controller-managed volume.");
  }
  const containers = [container, ...(sidecars ?? []), ...(podSpec?.initContainers ?? [])];
  if (containers.some((entry) => entry?.volumeMounts?.some(({ name }) => name === sharedHomeVolume) ||
      entry?.volumeDevices?.some(({ name }) => name === sharedHomeVolume))) {
    throw new Error("Shared home mounts are reserved for the workspace main container.");
  }

  const targets = (container?.volumeMounts ?? []).map(({ mountPath }) => mountPath);
  const sources = [];
  for (const mount of sharedHome.mounts) {
    if (!mount || Object.keys(mount).some((key) => !["subPath", "mountPath", "access"].includes(key)) ||
        !relativePath(mount.subPath) || !absolutePath(mount.mountPath) || !mount.mountPath.startsWith(home + "/") ||
        !["ro", "rw"].includes(mount.access) ||
        pathsOverlap(mount.subPath, ".paseo") || pathsOverlap(mount.mountPath, home + "/.paseo") ||
        harnessRoots.some((path) => mount.subPath === path || mount.mountPath === home + "/" + path)) {
      throw new Error("Shared home mounts require safe relative subPaths, destinations below /home/paseo outside .paseo, and explicit ro or rw access.");
    }
    // Sandboxes get provider credentials only through the plugin's redacted mirror, read-only.
    // The daemon's own credential files still hold refresh tokens, and a writable mirror could be
    // redirected through a symlinked directory.
    if (credentialFiles.some((file) => pathsOverlap(mount.subPath, file)) ||
        (pathsOverlap(mount.subPath, credentialMirror) &&
          !(mount.access === "ro" && mirroredFiles.includes(mount.subPath)))) {
      throw new Error("Shared home mounts may not include the daemon's own credential files. Mount provider credentials through sharedHome.providers, which uses the read-only credential mirror.");
    }
    if (targets.some((path) => pathsOverlap(path, mount.mountPath))) {
      throw new Error("Shared home mount destinations must be disjoint.");
    }
    if (sources.some((path) => pathsOverlap(path, mount.subPath))) {
      throw new Error("Shared home mount sources must be disjoint.");
    }
    targets.push(mount.mountPath);
    sources.push(mount.subPath);
    for (const mapping of [worktree, repository]) {
      if (mapping && (pathsOverlap(mapping.basePath, mount.mountPath) ||
          (mapping.claimName === sharedHome.claimName &&
            (!mapping.subPath || pathsOverlap(mapping.subPath, mount.subPath))))) {
        throw new Error("Shared home mounts must be separate from worktree and repository mappings.");
      }
    }
  }
}

function validateProfile(name, profile) {
  if (!identifier.test(name) || typeof profile?.image !== "string" || !profile.image.trim()) {
    throw new Error("Each sandbox profile requires a valid name and an image.");
  }
  if (profile.label !== undefined && (typeof profile.label !== "string" || !profile.label.trim() || profile.label.length > 80)) {
    throw new Error("A profile label must contain 1 to 80 characters.");
  }
  if (profile.description !== undefined && (typeof profile.description !== "string" || !profile.description.trim() ||
      profile.description.length > 200 || /[\u0000-\u001f\u007f-\u009f]/.test(profile.description))) {
    throw new Error("A profile description must be one line of 1 to 200 characters.");
  }
  if (profile.appendPrivilegedSuffix !== undefined && typeof profile.appendPrivilegedSuffix !== "boolean") {
    throw new Error("appendPrivilegedSuffix must be a boolean.");
  }
  if (profile.profileChange !== undefined && !["graceful", "immediate"].includes(profile.profileChange)) {
    throw new Error("profileChange must be graceful or immediate.");
  }
  if (profile.idleMinutes !== undefined && !(Number.isSafeInteger(profile.idleMinutes) && profile.idleMinutes >= 0)) {
    throw new Error("idleMinutes must be a non-negative integer (0 disables the idle timeout).");
  }
  const docker = profile.docker;
  if (docker && (typeof docker.enabled !== "boolean" ||
      (docker.enabled && (name === "standard" || typeof docker.image !== "string" || !docker.image.trim())))) {
    throw new Error("Enable Docker in a separate profile and provide a Docker-in-Docker image.");
  }
  if (name === "docker" && !docker?.enabled) throw new Error("Enable the Docker sidecar to configure the docker profile.");
  if (docker?.socketGroup !== undefined && (!Number.isSafeInteger(docker.socketGroup) || docker.socketGroup < 0)) {
    throw new Error("The Docker socket group must be a non-negative numeric group ID.");
  }
  const pod = profile.podSpec;
  if (pod?.hostNetwork || pod?.hostPID || pod?.hostIPC || pod?.volumes?.some(({ hostPath }) => hostPath)) {
    throw new Error("Sandbox profiles cannot use host namespaces or hostPath volumes.");
  }
  if (profile.mcpRelay !== undefined) {
    const relay = profile.mcpRelay;
    parseUpstream(relay?.upstreamURL);
    if (!identifier.test(relay.caSecretName ?? "") || typeof relay.image !== "string" || !relay.image ||
        pod?.shareProcessNamespace || pod?.volumes?.some(({ name }) => name === relayShape.name) ||
        [profile.container, ...(profile.sidecars ?? []), ...(pod?.initContainers ?? [])].some((container) =>
          container?.name === relayShape.name || container?.volumeMounts?.some(({ name }) => name === relayShape.name) ||
          container?.volumeDevices?.some(({ name }) => name === relayShape.name))) {
      throw new Error("MCP relay requires a dedicated CA Secret, image and isolated container.");
    }
  }
  for (const container of [profile.container, ...(profile.sidecars ?? []), ...(pod?.initContainers ?? [])]) {
    const security = container?.securityContext;
    if (security?.privileged || security?.allowPrivilegeEscalation || security?.capabilities?.add?.length) {
      throw new Error("Only the controller-managed Docker sidecar can run with elevated privileges.");
    }
  }
  if (profile.trustedSharedProjects !== undefined) {
    throw new Error("trustedSharedProjects was removed. Warm pods now mount one prepared checkout each; remove the setting.");
  }
  // Same bound as the chart: each warm pod holds one prepared checkout on the daemon.
  if (profile.warmPoolCount !== undefined &&
      (!Number.isSafeInteger(profile.warmPoolCount) || profile.warmPoolCount < 0 || profile.warmPoolCount > 64)) {
    throw new Error("warmPoolCount must be an integer between 0 and 64.");
  }
  validateVolume(profile.worktree);
  if (profile.repository) validateVolume(profile.repository);
  if (profile.sharedHome !== undefined) validateSharedHome(profile);
  validateSsh(profile);
  // GIT_CONFIG_* in container.env must compose with the sandbox's Git settings (controller/pod.mjs).
  composeGitEnvironment(profile.container?.env ?? []);
  validateOptionalMounts(profile);
  if (profile.sessionPersistence !== undefined) {
    const { claimName, gid, harnesses } = profile.sessionPersistence ?? {};
    if (!harnesses || typeof harnesses !== "object" || Array.isArray(harnesses) ||
        !Object.keys(harnesses).length || Object.entries(harnesses).some(([harness, mapping]) =>
          !knownSessionHarness(harness) || !absolutePath(mapping?.configDir) || Object.keys(mapping).length !== 1)) {
      throw new Error("Session persistence requires supported harnesses with absolute config directories.");
    }
    const security = profile.container?.securityContext;
    const uid = security?.runAsUser ?? pod?.securityContext?.runAsUser;
    const group = security?.runAsGroup ?? pod?.securityContext?.runAsGroup;
    const statePaths = sessionMappings({ harnesses }).map(({ configDir, directory }) => configDir + "/" + directory);
    const targets = [sessionMount, ...statePaths];
    if (typeof claimName !== "string" || !identifier.test(claimName) ||
        targets.some((path, i) => targets.slice(0, i).some((other) => pathsOverlap(path, other))) ||
        !Number.isInteger(gid) || gid < 1 || gid > 2147483647 ||
        !Number.isInteger(uid) || uid < 1 || uid === sessionControllerUID || gid !== group ||
        pod?.securityContext?.fsGroup !== undefined || pod?.shareProcessNamespace ||
        [profile.worktree, profile.repository,
          profile.sharedHome].some((mapping) => mapping && (mapping.claimName === claimName ||
            (mapping.basePath && targets.some((path) => pathsOverlap(mapping.basePath, path))))) ||
        [...profile.container?.volumeMounts ?? [], ...profile.sharedHome?.mounts ?? []].some(({ mountPath }) =>
          targets.some((path) => pathsOverlap(mountPath, path))) ||
        pod?.volumes?.some((volume) => volume.name === sessionVolume || volume.persistentVolumeClaim?.claimName === claimName) ||
        [profile.container, ...profile.sidecars ?? [], ...pod?.initContainers ?? []].some((container) =>
          [...container?.volumeMounts ?? [], ...container?.volumeDevices ?? []].some(({ name }) => name === sessionVolume))) {
      throw new Error("Session persistence requires a dedicated PVC, disjoint session directories, and explicit non-root sandbox UID and matching GID without fsGroup.");
    }
  }
}

function containerResources(kind, name, resources) {
  const quantities = (values) => Object.fromEntries(
    ["cpu", "memory", "ephemeral-storage"].flatMap((key) => {
      const value = values?.[key];
      return typeof value === "string" || typeof value === "number" ? [[key, String(value)]] : [];
    }),
  );
  return { kind, name, requests: quantities(resources?.requests), limits: quantities(resources?.limits) };
}

function profileInfo(id, profile) {
  const privileged = Boolean(profile.docker?.enabled);
  const label = profile.label?.trim() ?? (id === "standard" ? "Pod" : privileged ? "Pod (+ Docker)" : id);
  return {
    id,
    label: privileged && profile.appendPrivilegedSuffix !== false ? `${label} (privileged)` : label,
    privileged,
    ...(profile.description && { description: profile.description.trim() }),
    // Where the plugin finds the SSH files to offer, and which hosts Git reaches over SSH.
    ...(profile.ssh && { ssh: { path: profile.ssh.path, hosts: profile.ssh.hosts } }),
    ...(profile.warmPoolCount > 0 && { warmPoolCount: profile.warmPoolCount }),
    resources: [
      containerResources("main", "main", profile.container?.resources),
      ...(profile.sidecars ?? []).map(({ name, resources }) => containerResources("sidecar", name, resources)),
      ...(privileged ? [containerResources("sidecar", "docker", profile.docker.resources)] : []),
      ...(profile.mcpRelay ? [containerResources("sidecar", relayShape.name, relayShape.resources)] : []),
      ...(profile.podSpec?.initContainers ?? []).map(({ name, resources }) => containerResources("init", name, resources)),
    ],
  };
}

// Every sandbox reaches Paseo's MCP tools through its relay, so a profile without one is a configuration
// error. The controller refuses to start rather than launch sandboxes without Paseo's tools.
export function requireMcpRelay(profiles) {
  const unrelayed = Object.entries(profiles ?? {}).filter(([, profile]) => !profile?.mcpRelay).map(([name]) => name);
  if (unrelayed.length) {
    throw new Error(`Profiles ${unrelayed.join(", ")} have no MCP relay. Set controller.sandbox.mcpRelay so every sandbox reaches Paseo's tools.`);
  }
}

export function profileRevision(profile) {
  return digest(JSON.stringify(profile)).toString("hex");
}

// Mount policy and selections have their own lifecycle. Existing assignments are
// still checked against all other installation profile settings.
export function podProfileRevision({ optionalMounts, ...profile }) {
  return profileRevision(profile);
}

// Only what shapes a pod: a label, description, idle time, warm-pool size or profileChange edit
// doesn't make a running sandbox stale.
export function podSettingsRevision({ optionalMounts, label, description, idleMinutes, warmPoolCount, profileChange,
  appendPrivilegedSuffix, ...settings }) {
  return profileRevision(settings);
}

// Enabled by the opt-in rollout chart. An omitted revision preserves the existing release behavior.
export function sandboxPodRevision() {
  return process.env.PASEO_SANDBOX_POD_REVISION;
}

// Release changes always drain active commands, including when a release changes the relay image
// or other profile settings at the same time. Older settings revisions compare the full profile.
export function podStalenessReason(pod, profile) {
  const annotations = pod.metadata.annotations ?? {};
  const revision = sandboxPodRevision();
  if (revision && annotations["paseo.dev/sandbox-pod-revision"] !== revision) return "SandboxUpdated";
  const current = "paseo.dev/settings-revision" in annotations
    ? annotations["paseo.dev/settings-revision"] === podSettingsRevision(profile)
    : annotations["paseo.dev/profile-revision"] === podProfileRevision(profile);
  return current ? undefined : "ProfileChanged";
}

export function createPolicy(config) {
  const profiles = new Map(Object.entries(config.profiles ?? {}));
  for (const [name, profile] of profiles) validateProfile(name, profile);
  if (!profiles.size) throw new Error("Configure at least one shared-worktree profile.");
  const sessionClaims = new Set([...profiles.values()].flatMap(({ sessionPersistence }) =>
    sessionPersistence ? [sessionPersistence.claimName] : []));
  for (const profile of profiles.values()) {
    const otherClaims = [profile.worktree, profile.repository, profile.sharedHome,
      ...Object.values(profile.optionalMounts ?? {}),
      ...profile.podSpec?.volumes?.map(({ persistentVolumeClaim }) => persistentVolumeClaim) ?? []];
    if (otherClaims.some((mapping) => mapping && sessionClaims.has(mapping.claimName))) {
      throw new Error("A session PVC cannot also be used for other sandbox mounts.");
    }
  }
  // A workspace can move between profiles, so its harness files must stay writable by one UID.
  const sessionUIDs = new Set([...profiles.values()].flatMap((profile) => profile.sessionPersistence
    ? [profile.container?.securityContext?.runAsUser ?? profile.podSpec?.securityContext?.runAsUser] : []));
  if (sessionUIDs.size > 1) throw new Error("Profiles that share session storage must run the sandbox as the same UID.");

  const principals = new Map();
  const tokens = new Set();
  const allowDirect = config.allowDirect === true;
  for (const [name, principal] of Object.entries(config.principals ?? {})) {
    const { gatewayIdentity, tokenSha256 } = principal ?? {};
    if (!identifier.test(name) ||
        (gatewayIdentity !== undefined && (typeof gatewayIdentity !== "string" ||
          !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(gatewayIdentity))) ||
        (!gatewayIdentity && !(allowDirect && tokenSha256)) ||
        (tokenSha256 !== undefined && (!allowDirect || !/^[a-f0-9]{64}$/.test(tokenSha256))) ||
        !Array.isArray(principal.profiles) || !principal.profiles.length ||
        principal.profiles.some((profile) => !profiles.has(profile)) ||
        tokens.has(principal.tokenSha256)) {
      throw new Error("Each principal requires a Gateway certificate identity and profile grants. Direct migration tokens require explicit opt-in.");
    }
    const mountEditors = principal.mountEditors ?? [];
    if (!Array.isArray(mountEditors) || mountEditors.some((profile) =>
      !principal.profiles.includes(profile) || !Object.keys(profiles.get(profile).optionalMounts ?? {}).length)) {
      throw new Error("Mount editors must be granted profiles with approved optional mounts.");
    }
    if (tokenSha256) tokens.add(tokenSha256);
    principals.set(name, {
      gatewayIdentity,
      hash: tokenSha256 ? Buffer.from(tokenSha256, "hex") : undefined,
      profiles: new Set(principal.profiles),
      mountEditors: new Set(mountEditors),
    });
  }
  if (!principals.size) throw new Error("Configure at least one controller principal.");

  return {
    authenticateGateway(socket, name) {
      const identity = principals.get(name)?.gatewayIdentity;
      if (!identity || !socket.authorized) return null;
      const certificate = socket.getPeerX509Certificate();
      return certificate?.checkHost(identity, { subject: "never", wildcards: false }) === identity ? name : null;
    },
    authenticateDirect(authorization) {
      if (!allowDirect) return null;
      const token = /^Bearer ([A-Za-z0-9_-]{43,256})$/.exec(authorization ?? "")?.[1];
      if (!token) return null;
      const hash = digest(token);
      let match = null;
      for (const [name, principal] of principals) {
        if (principal.hash && timingSafeEqual(hash, principal.hash)) match = name;
      }
      return match;
    },
    // Idle time in milliseconds after which an unused sandbox of this profile is deleted; 0 means never.
    canEditMounts(principal, name) {
      return principals.get(principal)?.mountEditors.has(name) === true;
    },
    // How a running sandbox meets a changed profile: graceful (default) waits until no command runs in it;
    // immediate replaces it at the next launch even then.
    profileChange(name) {
      return profiles.get(name)?.profileChange ?? "graceful";
    },
    idleMs(name) {
      return (profiles.get(name)?.idleMinutes ?? 120) * 60_000;
    },
    profilesFor(principal) {
      return Array.from(principals.get(principal)?.profiles ?? [], (id) => profileInfo(id, profiles.get(id)));
    },
    profileFor(principal, name) {
      return principals.get(principal)?.profiles.has(name) ? profiles.get(name) : undefined;
    },
  };
}

export function sandboxName(principal, workspaceId, instance) {
  return "sbx-" + digest(JSON.stringify([instance, principal, workspaceId])).toString("hex").slice(0, 32);
}
