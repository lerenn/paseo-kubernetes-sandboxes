import { sessionFinalizer, sessionMappings, sessionSlotSubPath, sessionMount, sessionVolume } from "./session-storage.mjs";
import { readFileSync } from "node:fs";
import { mountMappings } from "./profile-mounts.mjs";
import { relayShape } from "./mcp-relay.mjs";
import { pathsOverlap, podProfileRevision, sharedHomeVolume, volumeSubPath } from "./policy.mjs";

const dockerShape = JSON.parse(readFileSync(new URL(
  "../charts/paseo-sandboxes/files/docker-sidecar.json", import.meta.url), "utf8"));

export const managedBy = "paseo-sandbox-controller";
export const label = {
  managed: "app.kubernetes.io/managed-by",
  instance: "app.kubernetes.io/instance",
  principal: "paseo.dev/principal",
  assignment: "paseo.dev/assignment",
  pool: "paseo.dev/pool",
  reservation: "paseo.dev/reservation",
};

function restrictedContainer(container) {
  return {
    ...container,
    securityContext: {
      ...container.securityContext,
      seccompProfile: { type: "RuntimeDefault" },
      privileged: false,
      allowPrivilegeEscalation: false,
      capabilities: { drop: ["ALL"] },
    },
  };
}

function addDocker(docker, worktree, main, sidecars, volumes) {
  const { socket, stateMounts } = dockerShape;
  const host = `unix://${socket.mountPath}/${dockerShape.socketFile}`;
  const args = dockerShape.arguments.map((arg) => arg.replace("${HOST}", host).replace("${GROUP}", docker.socketGroup ?? 0));
  if (docker.storageDriver) args.push(dockerShape.storageDriverArgument + docker.storageDriver);
  volumes.push(
    { name: socket.name, emptyDir: {} },
    { name: stateMounts[0].name, emptyDir: docker.sizeLimit ? { sizeLimit: docker.sizeLimit } : {} },
  );
  main.volumeMounts.push(socket);
  main.env = [...(main.env ?? []).filter(({ name }) => name !== "DOCKER_HOST"), { name: "DOCKER_HOST", value: host }];
  sidecars.push({
    name: dockerShape.name,
    image: docker.image,
    command: dockerShape.command,
    args,
    securityContext: { privileged: true, runAsNonRoot: false, runAsUser: 0 },
    volumeMounts: [
      worktree, socket, ...stateMounts,
    ],
    readinessProbe: {
      exec: { command: dockerShape.probeCommand.map((arg) => arg.replace("${HOST}", host)) },
      periodSeconds: dockerShape.probePeriodSeconds,
      timeoutSeconds: dockerShape.probeTimeoutSeconds,
    },
    ...(docker.resources && { resources: docker.resources }),
  });
}

function addMcpRelay(relay, sidecars, volumes) {
  const { name, command, caPath, probePeriodSeconds, probeTimeoutSeconds, resources } = relayShape;
  volumes.push({ name, secret: { secretName: relay.caSecretName, items: [{ key: "ca.crt", path: "ca.crt" }] } });
  sidecars.push(restrictedContainer({
    name,
    image: relay.image,
    command,
    env: [{ name: "MCP_RELAY_UPSTREAM", value: relay.upstreamURL }],
    volumeMounts: [{ name, mountPath: caPath, readOnly: true }],
    securityContext: { readOnlyRootFilesystem: true, runAsNonRoot: true, runAsUser: 1000 },
    readinessProbe: {
      exec: { command: [...command, "--probe"] },
      periodSeconds: probePeriodSeconds,
      timeoutSeconds: probeTimeoutSeconds,
    },
    resources,
  }));
}

export function buildPod(name, principal, profileName, profile, { root, gitDir }, owner, trustedMounts, optionalMounts = []) {
  const volumes = [];
  const volumeMounts = [];
  function mount(name, volume, path) {
    volumes.push({ name, persistentVolumeClaim: { claimName: volume.claimName } });
    volumeMounts.push({ name, mountPath: path, subPath: volumeSubPath(volume, path) });
  }
  if (trustedMounts) {
    for (const [index, { claimName, mountPath, subPath }] of trustedMounts.entries()) {
      const name = `project-${index}`;
      volumes.push({ name, persistentVolumeClaim: { claimName } });
      volumeMounts.push({ name, mountPath, subPath });
    }
  } else {
    mount("worktree", profile.worktree, root);
  }
  const worktreeMount = volumeMounts[0];
  if (!trustedMounts && gitDir !== undefined) {
    if (!profile.repository) throw new Error("This profile requires a repository volume for linked worktrees.");
    if (typeof gitDir !== "string" || !gitDir.endsWith("/.git") ||
        gitDir === root + "/.git" || root.startsWith(gitDir + "/") || gitDir.startsWith(root + "/")) {
      throw new Error("Expected a separate Git metadata directory ending in /.git.");
    }
    mount("repository", profile.repository, gitDir);
    // The source checkout ($PASEO_SOURCE_CHECKOUT_PATH, the directory holding .git): setup and
    // teardown scripts run from it. Read-only, from the same volume, mounted before the
    // read-write .git it contains.
    // Skipped when it would expose more than one checkout: the whole repository volume, or a
    // tree that also holds worktrees, the shared home or other mapped storage.
    const gitMount = volumeMounts.pop();
    const sourcePath = gitDir.slice(0, -"/.git".length);
    const sourceSubPath = gitMount.subPath.slice(0, -"/.git".length);
    const claim = profile.repository.claimName;
    // Exposure is what the checkout's directory contains: another mapping at or below it, on the
    // filesystem or on the same claim. A same-claim mapping of the whole volume may hold anything.
    const inside = (parent, path) => path === parent || path.startsWith(parent + "/");
    const sharesStorage = ({ claimName, subPath, basePath, mountPath }) =>
      ((basePath ?? mountPath) && inside(sourcePath, basePath ?? mountPath)) ||
      (claimName === claim && (!subPath || inside(sourceSubPath, subPath)));
    const others = [
      profile.worktree,
      ...(profile.sharedHome?.mounts ?? []).map((entry) => ({ ...entry, claimName: profile.sharedHome.claimName })),
      ...optionalMounts,
    ];
    if (gitMount.subPath.endsWith("/.git") && sourceSubPath && !pathsOverlap(sourcePath, root) &&
        !others.some(sharesStorage)) {
      volumeMounts.push({ name: "repository", mountPath: sourcePath, subPath: sourceSubPath, readOnly: true });
    } else if (profile.docker?.enabled) {
      // The Docker admission policy requires the source checkout mount; say why instead of a denial.
      throw new Error("The source checkout overlaps mapped storage or is a whole volume; this Docker profile cannot launch it.");
    }
    volumeMounts.push(gitMount);
  }
  if (profile.sharedHome) {
    const { claimName, mounts } = profile.sharedHome;
    volumes.push({ name: sharedHomeVolume, persistentVolumeClaim: { claimName } });
    for (const { mountPath, subPath, access } of mounts) {
      volumeMounts.push({ name: sharedHomeVolume, mountPath, subPath, readOnly: access === "ro" });
    }
  }
  for (const [index, { claimName, mountPath, subPath, access }] of optionalMounts.entries()) {
    const name = `optional-${index}`;
    const readOnly = access === "ro";
    volumes.push({ name, persistentVolumeClaim: { claimName, readOnly } });
    volumeMounts.push({ name, mountPath, subPath, readOnly });
  }
  const storage = profile.sessionPersistence;
  if (storage) {
    volumes.push({ name: sessionVolume, persistentVolumeClaim: { claimName: storage.claimName } });
    volumeMounts.push({
      name: sessionVolume,
      mountPath: sessionMount,
      subPath: sessionSlotSubPath(name),
    });
  }
  const main = restrictedContainer({
    ...profile.container,
    name: "main",
    image: profile.image,
    command: ["sh", "-c", "while :; do sleep 3600 & wait $!; done"],
    workingDir: root,
    volumeMounts: [...(profile.container?.volumeMounts ?? []), ...volumeMounts],
  });
  const sidecars = (profile.sidecars ?? []).map(restrictedContainer);
  if (profile.docker?.enabled) addDocker(profile.docker, worktreeMount, main, sidecars, volumes);

  if (profile.mcpRelay) addMcpRelay(profile.mcpRelay, sidecars, volumes);

  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name,
      ...(storage && { finalizers: [sessionFinalizer] }),
      labels: { [label.managed]: managedBy, [label.principal]: principal, [label.instance]: owner.name },
      ownerReferences: [owner],
      annotations: {
        "paseo.dev/profile": profileName,
        "paseo.dev/profile-revision": podProfileRevision(profile),
        "paseo.dev/worktree": root,
        "paseo.dev/repository": gitDir ?? "",
      },
    },
    spec: {
      terminationGracePeriodSeconds: 5,
      ...(profile.podSpec ?? {}),
      restartPolicy: "Never",
      automountServiceAccountToken: false,
      volumes: [...(profile.podSpec?.volumes ?? []), ...volumes],
      containers: [main, ...sidecars],
      ...(profile.podSpec?.initContainers && { initContainers: profile.podSpec.initContainers.map(restrictedContainer) }),
    },
  };
}


// Rows for the Mounts table. Besides the backend details (kept for older plugins), each row has a
// kind and a group so the plugin can show daemon and sandbox paths, grouped: the workspace, one
// group per harness (from its config directory), other storage, and backend internals.
export function requiredProfileMounts(profile) {
  const harnesses = Object.entries(profile.sessionPersistence?.harnesses ?? {})
    .map(([harness, { configDir }]) => ({ group: harnessNames[harness] ?? harness[0].toUpperCase() + harness.slice(1), configDir }));
  const groupFor = (path) => harnesses.find(({ configDir }) => path === configDir || path.startsWith(configDir + "/"))?.group ?? "Other";
  const rows = mountMappings(profile).map(([label, { claimName, subPath, basePath }]) => ({
    label, source: pvcSource(claimName, subPath), destination: basePath,
    access: "rw", container: label === "Worktree" && profile.docker?.enabled ? `main, ${dockerShape.name}` : "main", mapping: true,
    kind: label === "Worktree" ? "worktree" : "repository", group: "Workspace",
    sandbox: label === "Worktree" ? `${basePath}/<workspace>` : `${basePath}/<repository>/.git`,
  }));
  // Each linked worktree's source checkout, the directory holding its .git, is mounted read-only.
  if (profile.repository) {
    const { claimName, subPath, basePath } = profile.repository;
    rows.push({
      label: "Source checkout", source: pvcSource(claimName, subPath ? `${subPath}/…` : "…"), destination: `${basePath}/…`,
      access: "ro", container: "main", mapping: true, kind: "source", group: "Workspace", sandbox: `${basePath}/<repository>`,
    });
  }
  // Use the pod builder for fixed volumes, omitting workspace-dependent mounts.
  const fixedProfile = { ...profile, docker: undefined };
  const { spec } = buildPod("inventory", "inventory", "inventory", fixedProfile, { root: "/" },
    { name: "inventory" }, []);
  if (profile.docker?.enabled) {
    const { socket, name, stateMounts } = dockerShape;
    spec.volumes.push({ name: socket.name, emptyDir: {} }, { name: stateMounts[0].name, emptyDir: {} });
    spec.containers[0].volumeMounts.push(socket);
    spec.containers.push({ name, volumeMounts: [socket, ...stateMounts] });
  }
  const volumes = new Map(spec.volumes.map(({ name, ...volume }) => [name, volume]));
  for (const container of [...spec.containers, ...(spec.initContainers ?? [])]) {
    for (const mount of container.volumeMounts ?? []) {
      const volume = volumes.get(mount.name) ?? {};
      const claim = volume.persistentVolumeClaim;
      const subPath = mount.subPathExpr ? `expression ${mount.subPathExpr}` : mount.subPath;
      const sourceName = volume.secret?.secretName ?? volume.configMap?.name ?? mount.name;
      const source = claim ? pvcSource(claim.claimName, subPath) :
        `${Object.keys(volume)[0] ?? "Volume"} ${sourceName}${subPath ? ":/" + subPath : ""}`;
      if (mount.name === sessionVolume) {
        rows.push({ label: "Session storage", source: pvcSource(claim.claimName, sessionSlotSubPath("<pod>")),
          destination: mount.mountPath, access: "rw", container: container.name,
          kind: "internal", group: "Internal", sandbox: mount.mountPath });
        continue;
      }
      const access = mount.readOnly || claim?.readOnly || volume.secret || volume.configMap ||
        volume.projected || volume.downwardAPI ? "ro" : "rw";
      // The shared home is the daemon's home directory: its subpaths are daemon paths.
      const home = mount.name === sharedHomeVolume && !mount.subPathExpr;
      const kind = home ? "home" : claim ? "volume" : "internal";
      rows.push({
        label: mount.name, source, destination: mount.mountPath, container: container.name, access, kind,
        group: kind === "internal" ? "Internal" : groupFor(mount.mountPath), sandbox: mount.mountPath,
        ...(home && { homePath: mount.subPath ?? "" }),
      });
    }
  }
  // The launcher links each harness's session directories into the pod's slot.
  if (profile.sessionPersistence) {
    for (const { harness, configDir, directory } of sessionMappings(profile.sessionPersistence)) {
      rows.push({ label: `${harnessNames[harness]} ${directory.replace("_", " ")}`, source: `Session storage:/<workspace>/${harness}/${directory}`,
        destination: `${configDir}/${directory}`, access: "rw", container: "main", link: true,
        kind: "session", group: groupFor(`${configDir}/${directory}`), sandbox: `${configDir}/${directory}` });
    }
  }
  return rows;
}

const harnessNames = { claude: "Claude", codex: "Codex" };

function pvcSource(claim, subPath) {
  return `PVC ${claim}:/${subPath ?? ""}`;
}
