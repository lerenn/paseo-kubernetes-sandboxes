// SSH keys in sandboxes (sandbox.ssh in the chart values, on by default).
//
// The plugin lists the daemon's SSH directory on the shared home without reading any file, and sends
// only the names it found: private keys named id_* that have a matching .pub, those .pub files,
// known_hosts and config. Each is mounted read-only, from the shared-home claim, at the same name under
// the sandbox's ~/.ssh, in the main container only. Never a directory mount, which would also expose
// agent sockets and anything else there. With at least one private key, the main container also gets a
// generated system Git config (a ConfigMap the chart renders) that sends the configured hosts, or
// host/owner prefixes, over SSH and checks host keys strictly. It includes the image's own /etc/gitconfig
// after its own rules, so an image rewrite in the other direction loses (see sandboxGitConfig), and a
// user's ~/.gitconfig still takes precedence over it.
export const sshFileName = /^(id_[A-Za-z0-9_-]{1,64}(\.pub)?|known_hosts|config)$/;
export const sshShape = Object.freeze({
  home: "/home/paseo/.ssh",
  volume: "sandbox-git",
  configPath: "/etc/paseo/gitconfig",
  configKey: "gitconfig",
  environment: "GIT_CONFIG_SYSTEM",
  // Variables a client could forward to drop the generated config or its strict host key checking; the
  // sandbox's own (unset) values win.
  keptEnvironment: ["GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_SSH_COMMAND", "GIT_SSH",
    "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS"],
  maxFiles: 16,
});
const hostName = /^(?=.{1,253}$)[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
// A host, or a host and an owner path (github.com/anyshift-io, gitlab.example.com/group/subgroup).
export const sshScope = (value) => typeof value === "string" && value.length <= 300 &&
  hostName.test(value.split("/")[0]) && value.split("/").slice(1).every((part) => /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/.test(part));
const configMapName = /^[a-z0-9]([-a-z0-9]{0,251}[a-z0-9])?$/;
const relativePath = (value) => typeof value === "string" && value.length <= 4096 && !value.startsWith("/") &&
  value.split("/").every((part) => part && part !== "." && part !== "..");

const overlap = (a, b) => a === b || a.startsWith(b + "/") || b.startsWith(a + "/");

// profile.ssh as the chart resolves it: { path, hosts, gitConfigMap }.
export function validateSsh(profile) {
  const { ssh } = profile;
  if (ssh === undefined) return;
  if (!profile.sharedHome) throw new Error("SSH keys in sandboxes require the shared home.");
  // The SSH directory must be reachable from sandboxes only through these read-only files: no other
  // shared-home mount, worktree or repository may expose it (a writable one would let a sandbox plant a
  // config the daemon's own ssh runs, or swap a key for a link to another file), and it must stay clear
  // of Paseo's and the harnesses' state.
  const { sharedHome, worktree, repository } = profile;
  const subPaths = [
    ...(sharedHome.mounts ?? []).map(({ subPath }) => subPath), ".paseo", ".paseo-sandbox", ".claude", ".codex",
    ...[worktree, repository].filter((mapping) => mapping?.claimName === sharedHome.claimName).map((mapping) => mapping.subPath ?? ""),
  ];
  if (typeof ssh?.path === "string" && subPaths.some((path) => path === "" || overlap(path, ssh.path))) {
    throw new Error("sandbox.ssh.path must not overlap shared-home mounts, worktree or repository storage, or Paseo's and the harnesses' directories.");
  }
  const targets = [...(sharedHome.mounts ?? []), ...(profile.container?.volumeMounts ?? [])].map(({ mountPath }) => mountPath);
  if (targets.some((path) => typeof path === "string" && (overlap(path, sshShape.home) || overlap(path, sshShape.configPath)))) {
    throw new Error(`Other mounts must stay clear of ${sshShape.home} and ${sshShape.configPath} when sandbox.ssh is on.`);
  }
  if (!ssh || typeof ssh !== "object" || Object.keys(ssh).some((key) => !["path", "hosts", "gitConfigMap"].includes(key)) ||
      !relativePath(ssh.path) || !Array.isArray(ssh.hosts) || !ssh.hosts.length || ssh.hosts.length > 16 ||
      !ssh.hosts.every(sshScope) ||
      typeof ssh.gitConfigMap !== "string" || !configMapName.test(ssh.gitConfigMap)) {
    throw new Error("sandbox.ssh needs a relative path on the shared home, 1 to 16 hosts or host/owner prefixes and the generated Git config.");
  }
}

// The SSH file names a launch or warm-pool publish reports, validated; undefined means none reported.
export function parseSshFiles(files) {
  if (files === undefined) return [];
  if (!Array.isArray(files) || files.length > sshShape.maxFiles || new Set(files).size !== files.length ||
      !files.every((name) => typeof name === "string" && sshFileName.test(name))) {
    throw new Error("Invalid SSH file list.");
  }
  return [...files].sort();
}

// The files a pod mounts: only when the profile enables SSH and at least one private key is present.
export function sshMounts(profile, files) {
  if (!profile.ssh) return [];
  const names = parseSshFiles(files);
  return names.some((name) => name.startsWith("id_") && !name.endsWith(".pub")) ? names : [];
}

export function addSsh(profile, names, main, volumes, sharedHomeVolume) {
  if (!names.length) return;
  const { path, gitConfigMap } = profile.ssh;
  for (const name of names) {
    main.volumeMounts.push({ name: sharedHomeVolume, mountPath: `${sshShape.home}/${name}`, subPath: `${path}/${name}`, readOnly: true });
  }
  volumes.push({ name: sshShape.volume, configMap: { name: gitConfigMap, items: [{ key: sshShape.configKey, path: sshShape.configKey }] } });
  main.volumeMounts.push({ name: sshShape.volume, mountPath: sshShape.configPath, subPath: sshShape.configKey, readOnly: true });
  main.env = [...(main.env ?? []).filter(({ name }) => name !== sshShape.environment),
    { name: sshShape.environment, value: sshShape.configPath }];
}

// The generated system Git config; the chart renders the same text into the ConfigMap.
//
// Git rewrites a URL once, with the longest matching insteadOf prefix, and on a tie with the one it read
// first. The image's /etc/gitconfig may send SSH URLs to https (url."https://github.com/".insteadOf =
// git@github.com:). So every URL form of a configured scope maps to SSH here, the SSH forms to
// themselves, and these rules come before the image's: they win ties and are at least as long.
export function sandboxGitConfig(scopes) {
  return [
    ...scopes.flatMap((scope) => {
      const [host, ...owner] = scope.split("/");
      const path = owner.length ? `${owner.join("/")}/` : "";
      const forms = [`https://${host}/${path}`, `ssh://git@${host}/${path}`, `git@${host}:${path}`];
      // Push URLs are rewritten by pushInsteadOf first, so an image rule there would send pushes to https.
      return [`[url "git@${host}:${path}"]`, ...forms.map((form) => `\tinsteadOf = ${form}`), ...forms.map((form) => `\tpushInsteadOf = ${form}`)];
    }),
    "[include]",
    "\tpath = /etc/gitconfig",
    "[core]",
    "\tsshCommand = ssh -o StrictHostKeyChecking=yes -o BatchMode=yes",
    "",
  ].join("\n");
}
