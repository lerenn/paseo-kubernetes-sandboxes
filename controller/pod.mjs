import { readFileSync } from "node:fs";
import { relayShape } from "./mcp-relay.mjs";
import { profileRevision, sharedHomeVolume, volumeSubPath } from "./policy.mjs";

const dockerShape = JSON.parse(readFileSync(new URL(
  "../charts/paseo-sandbox-controller/files/docker-sidecar.json", import.meta.url), "utf8"));

export const managedBy = "paseo-sandbox-controller";
export const label = {
  managed: "app.kubernetes.io/managed-by",
  instance: "app.kubernetes.io/instance",
  principal: "paseo.dev/principal",
  assignment: "paseo.dev/assignment",
  pool: "paseo.dev/pool",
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

export function buildPod(name, principal, profileName, profile, { root, gitDir }, owner, trustedMounts) {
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
  }
  if (profile.sharedHome) {
    const { claimName, mounts } = profile.sharedHome;
    volumes.push({ name: sharedHomeVolume, persistentVolumeClaim: { claimName } });
    for (const { mountPath, subPath, access } of mounts) {
      volumeMounts.push({ name: sharedHomeVolume, mountPath, subPath, readOnly: access === "ro" });
    }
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
      labels: { [label.managed]: managedBy, [label.principal]: principal, [label.instance]: owner.name },
      ownerReferences: [owner],
      annotations: {
        "paseo.dev/profile": profileName,
        "paseo.dev/profile-revision": profileRevision(profile),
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
