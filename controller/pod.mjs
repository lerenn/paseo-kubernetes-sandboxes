import { sessionFinalizer, sessionMappings, sessionSlotSubPath, sessionMount, sessionVolume } from "./session-storage.mjs";
import { readFileSync } from "node:fs";
import { mountMappings } from "./profile-mounts.mjs";
import { relayShape } from "./mcp-relay.mjs";
import { addSsh, sshMounts } from "./ssh.mjs";
import { credentialFiles, pathsOverlap, podProfileRevision, podSettingsRevision, sandboxPodRevision, sharedHomeVolume, volumeSubPath } from "./policy.mjs";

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

// Git metadata a sandbox must not write. Its main container runs as the daemon's UID and shares the
// checkout's Git directory, and the daemon, Paseo and the user later run Git there. Hooks, config
// (core.hooksPath, core.fsmonitor, core.sshCommand, filters, credential helpers, includes),
// info/attributes, submodule repositories, a planted commondir file, other worktrees' admin
// directories and the parked admin directories of prepared checkouts would all let a sandbox run code
// as the daemon. So the Git directory is mounted read-only as a whole, and only what ordinary Git work
// writes is mounted read-write over it: objects and refs, and the workspace's own admin directory.
// Reflogs are pod-local: the daemon's Git appends to a reflog through any symlink in its path, so a
// sandbox must never be able to place one there. Other worktrees' admin directories are hidden behind
// a pod-local empty directory.
export const writableGitPaths = ["objects", "refs"];
// Replace refs swap any object the daemon's Git (and Paseo's) reads: read-only inside the writable refs.
export const replaceRefs = "refs/replace";
export const gitWorktreesVolume = "git-worktrees";
// Git settings for every sandbox with Git metadata, from the environment, which takes precedence over
// every config file: no automatic gc or maintenance, which would try to pack refs in the read-only Git
// directory after a commit or fetch.
// An administrator's own GIT_CONFIG_COUNT/KEY_n/VALUE_n in container.env (such as a url.insteadOf) are
// kept, and these are appended after them.
export const sandboxGitSettings = Object.freeze([["gc.auto", "0"], ["maintenance.auto", "false"]]);
const gitConfigName = /^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/;

// The main container's environment with the sandbox Git settings composed into any GIT_CONFIG_* entries
// the profile sets. Refuses entries Git would read inconsistently: a missing or non-literal count, or
// keys and values that don't match it.
export function composeGitEnvironment(env = []) {
  const own = env.filter(({ name }) => gitConfigName.test(name));
  const literal = (name) => {
    const entry = own.find((item) => item.name === name);
    if (!entry) return undefined;
    if (typeof entry.value !== "string" || entry.valueFrom !== undefined) {
      throw new Error(`container.env ${name} must be a literal value to combine with the sandbox's Git settings.`);
    }
    return entry.value;
  };
  let count = 0;
  if (own.length) {
    const value = literal("GIT_CONFIG_COUNT");
    if (value === undefined || !/^(0|[1-9][0-9]?)$/.test(value)) {
      throw new Error("container.env sets GIT_CONFIG_KEY_n or GIT_CONFIG_VALUE_n without a GIT_CONFIG_COUNT from 0 to 99.");
    }
    count = Number(value);
    const expected = new Set(["GIT_CONFIG_COUNT", ...Array.from({ length: count }, (_, i) => [`GIT_CONFIG_KEY_${i}`, `GIT_CONFIG_VALUE_${i}`]).flat()]);
    if (own.length !== expected.size || own.some(({ name }) => !expected.has(name)) ||
        [...expected].some((name) => literal(name) === undefined)) {
      throw new Error(`container.env GIT_CONFIG_KEY_n and GIT_CONFIG_VALUE_n must be set for every n below GIT_CONFIG_COUNT (${count}), and only those.`);
    }
  }
  return [
    ...env.filter(({ name }) => !gitConfigName.test(name)),
    ...own.filter(({ name }) => name !== "GIT_CONFIG_COUNT"),
    ...sandboxGitSettings.flatMap(([key, value], index) => [
      { name: `GIT_CONFIG_KEY_${count + index}`, value: key }, { name: `GIT_CONFIG_VALUE_${count + index}`, value },
    ]),
    { name: "GIT_CONFIG_COUNT", value: String(count + sandboxGitSettings.length) },
  ];
}

// Git variables a launch's forwarded environment may not replace: the pod's own (unset or composed)
// values win, so a client can't drop the sandbox's Git settings, config files or ssh command.
export const keptGitEnvironment = Object.freeze(["GIT_CONFIG_PARAMETERS", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM",
  "GIT_CONFIG_GLOBAL", "GIT_SSH_COMMAND", "GIT_SSH", "GIT_CONFIG_COUNT"]);
export const keptEnvironmentFor = (pod) => [...new Set([...keptGitEnvironment,
  ...(pod.spec.containers.find(({ name }) => name === "main")?.env ?? []).map(({ name }) => name).filter((name) => /^GIT_/.test(name))])];
export const gitLogsVolume = "git-logs";
export const gitAdminLogsVolume = "git-admin-logs";
// Whether two git-admin annotations name the same admin directory: a warm pod records where it was
// parked, a launch where it is now.
export const sameGitAdmin = (a, b) =>
  typeof a === "string" && typeof b === "string" &&
  a.replace(/^paseo-sandbox-reserved\//, "worktrees/") === b.replace(/^paseo-sandbox-reserved\//, "worktrees/");
export const gitAdminName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const parkedAdmin = "paseo-sandbox-reserved";

// Validates the Git layout a launch or reservation reports: none, a standalone checkout (.git directory
// inside the worktree), or a linked worktree whose admin directory is <gitDir>/worktrees/<admin>, or
// parked in <gitDir>/paseo-sandbox-reserved/<admin> while a prepared checkout is reserved.
// Submodule repositories of a linked worktree, under <gitDir>/modules, whose worktrees for this workspace
// were created on the daemon (worktreeSetup). Each gets the main repository's treatment: the repository
// stays read-only (it is inside the read-only Git directory), with objects and refs read-write, reflogs
// pod-local, and this workspace's own admin directory read-write apart from its commondir and gitdir.
export const maxSubmodules = 128;
export const gitSubmoduleLogsVolume = "git-submodule-logs";
const modulePath = /^[A-Za-z0-9_][A-Za-z0-9._-]*(\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/;
export function parseSubmodules(submodules) {
  if (submodules === undefined) return [];
  if (!Array.isArray(submodules)) throw new Error("Invalid Git layout: submodules must be a list.");
  if (submodules.length > maxSubmodules) {
    throw new Error(`This workspace has ${submodules.length} submodule repositories; sandboxes support at most ${maxSubmodules}.`);
  }
  const list = submodules.map((entry) => {
    const { module, admin } = entry ?? {};
    if (typeof module !== "string" || !modulePath.test(module) || module.split("/").some((part) => part === "." || part === "..") ||
        !gitAdminName.test(admin ?? "") || Object.keys(entry).some((key) => !["module", "admin"].includes(key))) {
      throw new Error("Invalid Git layout: each submodule needs its repository path under .git/modules and its admin directory name.");
    }
    return { module, admin };
  }).sort((a, b) => a.module.localeCompare(b.module));
  if (new Set(list.map(({ module }) => module)).size !== list.length) throw new Error("Invalid Git layout: duplicate submodule.");
  return list;
}
export const submoduleAnnotation = (list) => list.map(({ module, admin }) => `${module}:${admin}`).join(",");
// The module paths a pod's paseo.dev/git-submodules annotation lists.
export const mountedSubmodules = (annotation) =>
  annotation.split(",").filter(Boolean).map((entry) => entry.slice(0, entry.lastIndexOf(":")));

export function parseGitLayout(git, gitDir) {
  const layout = git?.layout;
  if (layout === "none" || layout === "standalone") {
    if (gitDir !== undefined || Object.keys(git).length !== 1) throw new Error("Invalid Git layout.");
    return { layout };
  }
  if (layout === "linked" && typeof gitDir === "string" && gitAdminName.test(git.admin ?? "") &&
      (git.parked === undefined || typeof git.parked === "boolean") &&
      Object.keys(git).every((key) => ["layout", "admin", "parked", "submodules"].includes(key))) {
    const submodules = parseSubmodules(git.submodules);
    return { layout, admin: git.admin, ...(git.parked && { parked: true }), ...(submodules.length && { submodules }) };
  }
  throw new Error("This controller requires the workspace's Git layout. Upgrade the Paseo Kubernetes Sandbox plugin and the Gateway to v0.8.10 or later.");
}

export function buildPod(name, principal, profileName, profile, { root, gitDir, git, ssh }, owner, trustedMounts, optionalMounts = []) {
  const revision = sandboxPodRevision();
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
  const layout = trustedMounts ? undefined : parseGitLayout(git, gitDir);
  // A mount of a path below another mount of the same volume.
  const below = (base, suffix, readOnly) => volumeMounts.push({
    name: base.name, mountPath: `${base.mountPath}/${suffix}`, subPath: `${base.subPath}/${suffix}`, ...(readOnly && { readOnly }),
  });
  if (layout?.layout === "standalone") {
    // The checkout's own .git: read-only, and a mount point, so it can't be renamed away either. Its
    // HEAD and index live there too, so Git in the sandbox is read-mostly: no commits or fetches.
    below(worktreeMount, ".git", true);
    for (const entry of writableGitPaths) below(worktreeMount, `.git/${entry}`, false);
    below(worktreeMount, `.git/${replaceRefs}`, true);
    volumes.push({ name: gitLogsVolume, emptyDir: {} });
    volumeMounts.push({ name: gitLogsVolume, mountPath: `${root}/.git/logs` });
  }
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
    volumeMounts.push({ ...gitMount, readOnly: true });
    for (const entry of writableGitPaths) below(gitMount, entry, false);
    below(gitMount, replaceRefs, true);
    volumes.push({ name: gitLogsVolume, emptyDir: {} });
    volumeMounts.push({ name: gitLogsVolume, mountPath: `${gitDir}/logs` });
    // Other worktrees' admin directories stay out of sight, behind a pod-local empty directory, which
    // also gives the runtime somewhere to create this workspace's mount point.
    volumes.push({ name: gitWorktreesVolume, emptyDir: {} });
    volumeMounts.push({ name: gitWorktreesVolume, mountPath: `${gitDir}/worktrees` });
    // The workspace's own admin directory stays writable (HEAD, index, its logs), except the files that
    // locate the common directory and the checkout. A reserved checkout's admin directory is mounted
    // from where it is parked; the mount follows it when the claim moves it into worktrees/.
    const adminPath = `${gitDir}/worktrees/${layout.admin}`;
    const adminSubPath = `${gitMount.subPath}/${layout.parked ? parkedAdmin : "worktrees"}/${layout.admin}`;
    volumeMounts.push({ name: "repository", mountPath: adminPath, subPath: adminSubPath });
    for (const file of ["commondir", "gitdir"]) {
      volumeMounts.push({ name: "repository", mountPath: `${adminPath}/${file}`, subPath: `${adminSubPath}/${file}`, readOnly: true });
    }
    volumes.push({ name: gitAdminLogsVolume, emptyDir: {} });
    volumeMounts.push({ name: gitAdminLogsVolume, mountPath: `${adminPath}/logs` });
    // Submodule repositories, each like the main one (see parseSubmodules). Their reflogs share one
    // pod-local volume.
    if (layout.submodules?.length) volumes.push({ name: gitSubmoduleLogsVolume, emptyDir: {} });
    for (const [index, { module, admin }] of (layout.submodules ?? []).entries()) {
      const base = { name: "repository", mountPath: `${gitDir}/modules/${module}`, subPath: `${gitMount.subPath}/modules/${module}` };
      for (const entry of writableGitPaths) below(base, entry, false);
      below(base, replaceRefs, true);
      volumeMounts.push({ name: gitSubmoduleLogsVolume, mountPath: `${base.mountPath}/logs`, subPath: `${index}/logs` });
      const moduleAdmin = { name: "repository", mountPath: `${base.mountPath}/worktrees/${admin}`, subPath: `${base.subPath}/worktrees/${admin}` };
      volumeMounts.push({ ...moduleAdmin });
      for (const file of ["commondir", "gitdir"]) below(moduleAdmin, file, true);
      volumeMounts.push({ name: gitSubmoduleLogsVolume, mountPath: `${moduleAdmin.mountPath}/logs`, subPath: `${index}/admin-logs` });
    }
    // The checkout's .git file, which would otherwise redirect the daemon's Git to any directory.
    below(worktreeMount, ".git", true);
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
  if (layout && layout.layout !== "none") {
    main.env = composeGitEnvironment(main.env);
  }
  // SSH key files from the shared home, read-only and in main only (controller/ssh.mjs).
  const sshFiles = sshMounts(profile, ssh);
  addSsh(profile, sshFiles, main, volumes, sharedHomeVolume);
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
        "paseo.dev/settings-revision": podSettingsRevision(profile),
        ...(revision && { "paseo.dev/sandbox-pod-revision": revision }),
        "paseo.dev/worktree": root,
        "paseo.dev/repository": gitDir ?? "",
        "paseo.dev/git-layout": layout?.layout ?? "none",
        "paseo.dev/ssh-files": sshFiles.join(","),
        "paseo.dev/git-submodules": submoduleAnnotation(layout?.submodules ?? []),
        "paseo.dev/git-admin": layout?.layout === "linked" ? `${layout.parked ? parkedAdmin : "worktrees"}/${layout.admin}` : "",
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
    .map(([harness, { configDir }]) => ({ harness, group: harnessName(harness), configDir }));
  const harnessOf = (path) => harnesses.find(({ configDir }) => path === configDir || path.startsWith(configDir + "/"));
  // Well-known home directories that are not a harness's: SSH material.
  const sshDir = (path) => /\/\.ssh(\/|$)/.test(path);
  const groupFor = (path) => harnessOf(path)?.group ?? (sshDir(path) ? "SSH" : "Other");
  // A file in a harness's configuration directory: credentials, settings, or its file name.
  const fileName = (path) => {
    if (sshDir(path)) {
      const file = path.slice(path.lastIndexOf("/") + 1);
      return file === "known_hosts" ? "SSH known hosts" : file === "config" ? "SSH config"
        : /^id_/.test(file) ? `SSH key (${file.replace(/\.pub$/, "")}${file.endsWith(".pub") ? ", public" : ""})` : `SSH ${file}`;
    }
    const owner = harnessOf(path);
    if (!owner) return path.slice(path.lastIndexOf("/") + 1);
    const relative = `${owner.configDir.slice(owner.configDir.lastIndexOf("/") + 1)}${path.slice(owner.configDir.length)}`;
    if (credentialFiles.includes(relative)) return `${owner.group} credentials`;
    if (settingsFiles.includes(relative)) return `${owner.group} settings`;
    return `${owner.group} ${relative.slice(relative.lastIndexOf("/") + 1)}`;
  };
  const rows = [];
  // Per-workspace paths use placeholders shaped by the profile's path depth.
  const worktree = profile.worktree;
  rows.push({
    label: "Worktree", name: "Paseo worktree", source: pvcSource(worktree.claimName, worktree.subPath), destination: worktree.basePath,
    access: "rw", container: profile.docker?.enabled ? `main, ${dockerShape.name}` : "main", mapping: true,
    kind: "worktree", group: "Workspace", sandbox: `${worktree.basePath}/${worktreePlaceholder(worktree)}`,
  });
  // A linked worktree's source checkout and Git directory are read-only; only objects, refs and the
  // workspace's own admin directory are writable over them (see writableGitPaths).
  if (profile.repository) {
    const { claimName, subPath, basePath } = profile.repository;
    const repository = `${basePath}/${repositoryPlaceholder(profile.repository)}`;
    const git = (path) => ({ source: pvcSource(claimName, subPath ? `${subPath}/…/${path}` : `…/${path}`), destination: `${basePath}/…/${path}` });
    rows.push({
      label: "Source checkout", name: "Source code", source: pvcSource(claimName, subPath ? `${subPath}/…` : "…"), destination: `${basePath}/…`,
      access: "ro", container: "main", mapping: true, kind: "source", group: "Workspace", sandbox: repository,
    }, {
      label: "Linked Git metadata", name: "Git metadata", ...git(".git"),
      access: "ro", container: "main", mapping: true, kind: "repository", group: "Workspace", sandbox: `${repository}/.git`,
    }, ...writableGitPaths.map((entry) => ({
      label: `Git ${entry}`, name: `Git ${entry}`, ...git(`.git/${entry}`),
      access: "rw", container: "main", mapping: true, kind: "repository", group: "Workspace", sandbox: `${repository}/.git/${entry}`,
    })), {
      label: "Workspace Git admin", name: "Workspace Git admin", ...git(".git/worktrees/<worktree>"),
      access: "rw", container: "main", mapping: true, kind: "repository", group: "Workspace",
      sandbox: `${repository}/.git/worktrees/<worktree>`,
    });
  }
  // Use the pod builder for fixed volumes, omitting workspace-dependent mounts.
  const fixedProfile = { ...profile, docker: undefined };
  // SSH files are discovered per launch (controller/ssh.mjs); show them with a key-name placeholder.
  const { spec } = buildPod("inventory", "inventory", "inventory", fixedProfile,
    { root: "/", git: { layout: "none" }, ...(profile.ssh && { ssh: ["config", "id_KEY", "id_KEY.pub", "known_hosts"] }) },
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
        rows.push({ label: "Session storage", name: "Session slot", source: pvcSource(claim.claimName, sessionSlotSubPath("<pod>")),
          destination: mount.mountPath, access: "rw", container: container.name,
          kind: "slot", group: "Internal", sandbox: mount.mountPath });
        continue;
      }
      const access = mount.readOnly || claim?.readOnly || volume.secret || volume.configMap ||
        volume.projected || volume.downwardAPI ? "ro" : "rw";
      // The shared home is the daemon's home directory: its subpaths are daemon paths.
      const home = mount.name === sharedHomeVolume && !mount.subPathExpr;
      const kind = home ? "home" : claim ? "volume" : "internal";
      const name = home ? fileName(mount.mountPath) : mount.name === "docker-state"
        ? `${capitalize(mount.mountPath.slice(mount.mountPath.lastIndexOf("/") + 1))} data` : internalNames[mount.name] ?? mount.name;
      rows.push({
        label: mount.name, name, source, destination: mount.mountPath, container: container.name, access, kind,
        group: mount.name === "sandbox-git" ? "SSH" : kind === "internal" ? "Internal" : groupFor(mount.mountPath), sandbox: mount.mountPath,
        ...(home && { homePath: mount.subPath ?? "" }),
      });
    }
  }
  // The launcher links each harness's session directories into the pod's slot.
  if (profile.sessionPersistence) {
    for (const { harness, configDir, directory } of sessionMappings(profile.sessionPersistence)) {
      rows.push({ label: `${harnessNames[harness]} ${directory.replace("_", " ")}`, name: `${harnessName(harness)} ${sessionNames[directory] ?? directory.replace(/_/g, " ")}`,
        source: `Session storage:/<workspace>/${harness}/${directory}`,
        destination: `${configDir}/${directory}`, access: "rw", container: "main", link: true,
        kind: "session", group: groupFor(`${configDir}/${directory}`), sandbox: `${configDir}/${directory}` });
    }
  }
  // One row per mount shared by several containers (the Docker socket in main and the sidecar).
  const merged = [];
  for (const row of rows) {
    const same = merged.find((other) => other.kind === row.kind && other.name === row.name &&
      other.sandbox === row.sandbox && other.access === row.access && other.source === row.source);
    if (same) same.container = `${same.container}, ${row.container}`;
    else merged.push({ ...row });
  }
  for (const row of merged) {
    for (const key of ["name", "label", "source", "destination", "sandbox"]) {
      if (typeof row[key] === "string") row[key] = row[key].replaceAll("id_KEY", "id_*");
    }
  }
  return merged;
}

const harnessNames = { claude: "Claude", codex: "Codex" };
// Provider settings files (mirrors plugin/server/provider-files.ts); credentials come from policy.
const settingsFiles = [".claude/settings.json", ".codex/config.toml"];
const harnessName = (harness) => harnessNames[harness] ?? harness[0].toUpperCase() + harness.slice(1);
const sessionNames = { projects: "sessions", sessions: "sessions", archived_sessions: "archived sessions" };
const internalNames = { [relayShape.name]: "MCP relay certificate", "docker-socket": "Docker socket", "sandbox-git": "SSH git settings" };
const capitalize = (text) => text[0].toUpperCase() + text.slice(1);

// Placeholders for the per-workspace part of a path, one segment per level of the volume's depth.
function worktreePlaceholder({ basePath, pathDepth }) {
  if (pathDepth === 2) return basePath.endsWith("/.paseo/worktrees") ? "<project-hash>/<worktree>" : "<project>/<worktree>";
  if (pathDepth > 2) return [...Array.from({ length: pathDepth - 1 }, (_, index) => `<dir-${index + 1}>`), "<worktree>"].join("/");
  return "<worktree>";
}
function repositoryPlaceholder({ pathDepth }) {
  const levels = Math.max(1, (pathDepth ?? 2) - 1);
  const named = ["<repository>", "<owner>", "<host>"];
  return Array.from({ length: levels }, (_, index) => named[index] ?? `<dir-${levels - index}>`).reverse().join("/");
}

function pvcSource(claim, subPath) {
  return `PVC ${claim}:/${subPath ?? ""}`;
}
