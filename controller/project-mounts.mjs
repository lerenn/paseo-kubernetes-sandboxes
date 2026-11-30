import { absolutePath, pathsOverlap, validateVolume, volumeSubPath } from "./policy.mjs";

export function trustedProjectMounts(profile, inventory) {
  if (profile.docker?.enabled) throw new Error("Trusted project mounts require a Standard profile.");
  const { projects, daemonHome } = profile.trustedSharedProjects;
  if (!absolutePath(daemonHome) || !Array.isArray(projects) || !Array.isArray(inventory)) {
    throw new Error("Trusted project mounts require a daemon home, explicit project mappings, and a full inventory.");
  }
  for (const mapping of [profile.worktree, ...projects]) {
    validateVolume(mapping);
    if (!mapping.subPath) throw new Error("Trusted project mappings must use explicit PVC subdirectories.");
  }
  const mounts = [];
  const add = (mapping, mountPath, subPath) => {
    const { claimName } = mapping;
    if (!absolutePath(mountPath) || daemonHome === mountPath || daemonHome.startsWith(mountPath + "/")) {
      throw new Error("Trusted project mounts must keep the daemon home outside project mappings.");
    }
    if (mountPath.startsWith(daemonHome + "/") && mapping !== profile.worktree) {
      const projectBase = mapping.basePath.slice(daemonHome.length + 1);
      if (!mapping.basePath.startsWith(daemonHome + "/") || projectBase.startsWith(".") ||
          (profile.sharedHome?.claimName === claimName && mapping.subPath.startsWith("."))) {
        throw new Error("Projects inside daemon home require a dedicated non-hidden project base and backing subdirectory.");
      }
    }
    if (profile.container?.volumeMounts?.some((entry) => pathsOverlap(entry.mountPath, mountPath)) ||
        profile.podSpec?.volumes?.some((volume) => volume.persistentVolumeClaim?.claimName === claimName)) {
      throw new Error("Trusted project volumes must use controller-managed mounts.");
    }
    for (const existing of mounts) {
      if (existing.claimName === claimName && existing.mountPath === mountPath && existing.subPath === subPath) return;
      if (pathsOverlap(existing.mountPath, mountPath) ||
          (existing.claimName === claimName && pathsOverlap(existing.subPath, subPath))) {
        throw new Error("Trusted project mounts overlap on the PVC or in the container.");
      }
    }
    if (profile.sharedHome?.mounts.some((selected) =>
      pathsOverlap(selected.mountPath, mountPath) ||
      (profile.sharedHome.claimName === claimName && pathsOverlap(selected.subPath, subPath)))) {
      throw new Error("Trusted project mounts overlap selected provider files.");
    }
    mounts.push({ claimName, mountPath, subPath });
  };
  const worktreeRoot = profile.worktree.basePath;
  if (worktreeRoot.startsWith(daemonHome + "/") && worktreeRoot !== daemonHome + "/.paseo/worktrees") {
    throw new Error("Trusted worktree root inside daemon home must be the Paseo worktrees directory.");
  }
  add(profile.worktree, worktreeRoot, profile.worktree.subPath);

  function mappingFor(mappings, path) {
    const candidates = mappings.filter(({ basePath }) => path.startsWith(basePath + "/"));
    if (candidates.length !== 1) throw new Error("A registered project path has no unique trusted PVC mapping.");
    return candidates[0];
  }
  if (inventory.length > 128) throw new Error("Trusted warm pools support up to 128 registered projects.");
  for (const { root, gitDir, revision } of inventory) {
    if (revision !== undefined && (typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision))) {
      throw new Error("Invalid registered project revision.");
    }
    if (!absolutePath(root) || (gitDir !== undefined && (!absolutePath(gitDir) || !gitDir.endsWith("/.git") ||
        pathsOverlap(root, gitDir)))) {
      throw new Error("Invalid registered project or linked Git metadata path.");
    }
    const mapping = mappingFor(projects, root);
    add(mapping, root, volumeSubPath(mapping, root));
    if (gitDir && !inventory.some(({ root: project }) => gitDir === project + "/.git")) {
      const gitMapping = mappingFor(profile.repository ? [profile.repository] : projects, gitDir);
      validateVolume(gitMapping);
      if (!gitMapping.subPath) throw new Error("Trusted Git metadata requires an explicit PVC subdirectory.");
      add(gitMapping, gitDir, volumeSubPath(gitMapping, gitDir));
    }
  }
  return mounts.sort((a, b) => a.mountPath.localeCompare(b.mountPath, "en"));
}
