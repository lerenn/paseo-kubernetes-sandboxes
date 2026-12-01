import { absolutePath, pathsOverlap, profileRevision } from "./policy.mjs";
import { sessionMappings, sessionMount } from "./session-storage.mjs";

const id = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const optionalRoot = "/home/paseo/mounts";
const sensitive = /(?:^|\/)(?:\.[^/]+|[^/]*(?:auth|credential|secret|token|password|kubeconfig|id_rsa|id_ed25519|private[-_]?key)[^/]*|[^/]+\.(?:pem|key|p12|pfx|kdbx))(?:\/|$)/i;
const matches = (a, b) => pathsOverlap(a, b) || a === "/" || b === "/";

export function mountMappings(profile) {
  return [
    ["Worktree", profile.worktree],
    ["Linked Git metadata", profile.repository],
    ...(profile.trustedSharedProjects?.projects ?? []).map((mapping) => ["Trusted project", mapping]),
  ].filter(([, mapping]) => mapping);
}

export function validateOptionalMounts(profile) {
  const options = profile.optionalMounts;
  if (options === undefined) return;
  if (profile.docker?.enabled || !options || typeof options !== "object" || Array.isArray(options) ||
      Object.keys(options).length > 32) {
    throw new Error("Optional mounts require a non-Docker profile and at most 32 approved entries.");
  }
  const mappings = mountMappings(profile).map(([, mapping]) => mapping);
  const claims = [
    ...mappings.map(({ claimName }) => claimName),
    profile.sharedHome?.claimName,
    profile.sessionPersistence?.claimName,
    ...(profile.podSpec?.volumes ?? []).map((volume) => volume.persistentVolumeClaim?.claimName),
  ];
  const reserved = [
    ...mappings.map(({ basePath }) => basePath),
    ...(profile.sharedHome?.mounts ?? []).map(({ mountPath }) => mountPath),
    ...(profile.container?.volumeMounts ?? []).map(({ mountPath }) => mountPath),
    ...(profile.sessionPersistence ? [sessionMount, ...sessionMappings(profile.sessionPersistence)
      .map(({ configDir, directory }) => configDir + "/" + directory)] : []),
  ];
  const seen = [];
  for (const [name, mount] of Object.entries(options)) {
    if (!id.test(name) || !mount ||
        Object.keys(mount).some((key) => !["claimName", "subPath", "mountPath", "access", "allowSensitive"].includes(key)) ||
        typeof mount.claimName !== "string" || !id.test(mount.claimName) ||
        typeof mount.subPath !== "string" || !/^[\w.-]+(?:\/[\w.-]+)*$/.test(mount.subPath) ||
        mount.subPath.length > 1024 || mount.subPath.split("/").some((part) => part === "." || part === "..") ||
        !absolutePath(mount.mountPath) || !mount.mountPath.startsWith(optionalRoot + "/") ||
        !/^[\w./-]+$/.test(mount.mountPath) || (mount.access !== undefined && !["ro", "rw"].includes(mount.access)) ||
        (mount.allowSensitive !== undefined && typeof mount.allowSensitive !== "boolean") ||
        ((sensitive.test(mount.subPath) || sensitive.test(mount.mountPath)) && mount.allowSensitive !== true)) {
      throw new Error("Optional mounts require an exact approved PVC subpath, access, and destination below /home/paseo/mounts.");
    }
    if (claims.includes(mount.claimName) || reserved.some((path) => matches(path, mount.mountPath)) ||
        seen.some((entry) => matches(entry.mountPath, mount.mountPath) ||
          (entry.claimName === mount.claimName && matches(entry.subPath, mount.subPath)))) {
      throw new Error("Optional mounts must use dedicated PVCs and disjoint sources and destinations.");
    }
    seen.push(mount);
  }
  if (profile.podSpec?.volumes?.some(({ name }) => name.startsWith("optional-"))) {
    throw new Error("The optional- volume name prefix is reserved.");
  }
}

function approved(profile) {
  return Object.entries(profile.optionalMounts ?? {}).sort(([a], [b]) => a.localeCompare(b, "en"))
    .map(([id, { claimName, subPath, mountPath, access = "ro" }]) => ({ id, claimName, subPath, mountPath, access }));
}

export class MountUpdateError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// The backend Deployment uses Recreate. Serialize writes across profiles so each update
// replaces the latest ConfigMap snapshot and retains other principals' settings.
export async function createMountSelections({ policy, load, save }) {
  let records = await load();
  let pending = Promise.resolve();
  const key = (principal, name) => profileRevision([principal, name]);
  const permitted = (principal, name) => policy.profileFor(principal, name);
  const selected = (mount, record) => record?.[mount.id] === profileRevision(mount);

  function available(principal, name) {
    const profile = permitted(principal, name);
    if (!profile) throw new MountUpdateError(403, "Profile is unavailable for this credential.");
    const record = records[key(principal, name)];
    return approved(profile).map((mount) => ({ ...mount, revision: profileRevision(mount), enabled: selected(mount, record) }));
  }

  return {
    available,
    effective(principal, name) {
      return available(principal, name).filter(({ enabled }) => enabled).map(({ enabled, id, revision, ...mount }) => mount);
    },
    set(principal, name, input) {
      const result = pending.then(async () => {
        if (!policy.canEditMounts(principal, name)) {
          throw new MountUpdateError(403, "This credential cannot edit mounts for this profile.");
        }
        const { id, enabled, revision } = input;
        if (Object.keys(input).some((key) => !["id", "enabled", "revision"].includes(key))) {
          throw new MountUpdateError(400, "Choose an approved optional mount.");
        }
        const mount = approved(permitted(principal, name)).find((entry) => entry.id === id);
        if (!mount || typeof enabled !== "boolean") throw new MountUpdateError(400, "Choose an approved optional mount.");
        if (revision !== profileRevision(mount)) {
          throw new MountUpdateError(409, "The approved mount changed. Refresh mounts and try again.");
        }
        const profileKey = key(principal, name);
        if (selected(mount, records[profileKey]) === enabled) return;
        const record = { ...records[profileKey] };
        if (enabled) record[id] = profileRevision(mount);
        else delete record[id];
        const next = { ...records };
        if (Object.keys(record).length) next[profileKey] = record;
        else delete next[profileKey];
        try {
          await save(next);
          records = next;
        } catch (error) {
          records = await load();
          throw error;
        }
      });
      pending = result.catch(() => {});
      return result;
    },
  };
}
