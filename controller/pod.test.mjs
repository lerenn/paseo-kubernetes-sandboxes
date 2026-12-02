import assert from "node:assert/strict";
import test from "node:test";
import { buildPod, mountedSubmodules, submoduleAnnotation } from "./pod.mjs";

const owner = { apiVersion: "v1", kind: "Service", name: "controller", uid: "service-uid" };
const root = "/paseo/worktrees/demo";
const profile = { image: "sandbox:test", worktree: { claimName: "shared", basePath: "/paseo/worktrees", subPath: "worktrees" } };
const build = (id, spec = profile) => buildPod("sandbox", "daemon", id, spec, { root, git: { layout: "none" } }, owner);

test("standard sandbox drops capabilities and has no Docker sidecar or service account token", () => {
  const { spec } = build("standard");
  assert.equal(spec.automountServiceAccountToken, false);
  assert.equal(spec.containers.length, 1);
  assert.equal(spec.containers[0].securityContext.privileged, false);
  assert.equal(spec.containers[0].securityContext.allowPrivilegeEscalation, false);
  assert.deepEqual(spec.containers[0].securityContext.capabilities.drop, ["ALL"]);
});

test("Docker sidecar uses the same worktree subPath and a separate disk-backed state volume", () => {
  const { spec } = build("docker", {
    ...profile,
    docker: { enabled: true, image: "docker:dind", sizeLimit: "20Gi" },
  });
  const [main, docker] = spec.containers;
  assert.equal(main.securityContext.privileged, false);
  assert.equal(docker.securityContext.privileged, true);
  assert.deepEqual(main.volumeMounts[0], { name: "worktree", mountPath: root, subPath: "worktrees/demo" });
  assert.deepEqual(docker.volumeMounts[0], main.volumeMounts[0]);
  assert.equal(main.env.find(({ name }) => name === "DOCKER_HOST").value, "unix:///run/paseo-docker/docker.sock");
  assert.ok(docker.args.includes("--host=unix:///run/paseo-docker/docker.sock"));
  assert.deepEqual(spec.volumes.find(({ name }) => name === "docker-state").emptyDir, { sizeLimit: "20Gi" });
  assert.equal(main.volumeMounts.some(({ name }) => name === "docker-state"), false);
  assert.ok(docker.volumeMounts.some(({ name, mountPath }) => name === "docker-state" && mountPath === "/var/lib/docker"));
});

test("selective home mounts remain in main for Standard and Docker", () => {
  const sharedHome = {
    claimName: "shared",
    mounts: [
      { subPath: ".codex/auth.json", mountPath: "/home/paseo/.codex/auth.json", access: "ro" },
      { subPath: "provider-only/claude", mountPath: "/home/paseo/.claude/cache", access: "rw" },
    ],
  };
  for (const id of ["standard", "docker"]) {
    const { spec } = build(id, {
      ...profile,
      sharedHome,
      sidecars: [{ name: "extra" }],
      podSpec: { initContainers: [{ name: "init" }] },
      ...(id === "docker" && { docker: { enabled: true, image: "docker:dind" } }),
    });
    const [main, ...sidecars] = spec.containers;
    assert.equal(spec.volumes.filter(({ name }) => name === "shared-home").length, 1);
    assert.deepEqual(spec.volumes.find(({ name }) => name === "shared-home").persistentVolumeClaim, { claimName: "shared" });
    assert.deepEqual(main.volumeMounts, [
      { name: "worktree", mountPath: root, subPath: "worktrees/demo" },
      ...sharedHome.mounts.map(({ subPath, mountPath, access }) => ({ name: "shared-home", subPath, mountPath, readOnly: access === "ro" })),
      ...(id === "docker" ? [{ name: "docker-socket", mountPath: "/run/paseo-docker" }] : []),
    ]);
    for (const container of [...sidecars, ...spec.initContainers]) {
      assert.ok(!container.volumeMounts?.some(({ name }) => name === "shared-home"));
    }
  }
  assert.ok(!build("standard").spec.volumes.some(({ name }) => name === "shared-home"));
});

test("linked worktrees also mount their source checkout read-only, below the writable .git", async () => {
  const { buildPod } = await import("./pod.mjs");
  for (const repository of [
    { claimName: "repos", basePath: "/home/paseo/src", subPath: "src" },
    { claimName: "repos", basePath: "/home/paseo/src", subPath: "src", pathDepth: 4 },
    { claimName: "repos", basePath: "/home/paseo/src" },
  ]) {
    const profile = { image: "i", worktree: { claimName: "wt", basePath: "/home/paseo/.paseo/worktrees" }, repository };
    const pod = buildPod("sbx-a", "p", "standard", profile,
      { root: "/home/paseo/.paseo/worktrees/abc/w", gitDir: "/home/paseo/src/github.com/org/repo/.git", git: { layout: "linked", admin: "w" } }, { name: "o", uid: "u" });
    const mounts = pod.spec.containers[0].volumeMounts.filter(({ name }) => name === "repository");
    const prefix = repository.subPath ? "src/" : "";
    assert.deepEqual(mounts.slice(0, 2), [
      { name: "repository", mountPath: "/home/paseo/src/github.com/org/repo", subPath: `${prefix}github.com/org/repo`, readOnly: true },
      { name: "repository", mountPath: "/home/paseo/src/github.com/org/repo/.git", subPath: `${prefix}github.com/org/repo/.git`, readOnly: true },
    ]);
    assert.equal(pod.spec.volumes.filter(({ name }) => name === "repository").length, 1);
  }
});

test("the source checkout is not mounted when it would expose a whole volume or other checkouts", () => {
  const sourceMounts = (profile, root, gitDir) => buildPod("sbx-a", "p", "standard", { image: "i", ...profile },
    { root, gitDir, git: { layout: "linked", admin: "w" } }, { name: "o", uid: "u" }).spec.containers[0].volumeMounts
    .filter(({ name, readOnly, mountPath }) => name === "repository" && readOnly && mountPath === gitDir.slice(0, -5));
  // .git directly at the repository base with no volume subPath: the whole PVC.
  assert.deepEqual(sourceMounts({
    worktree: { claimName: "wt", basePath: "/w" }, repository: { claimName: "repos", basePath: "/home/paseo/src/repo" },
  }, "/w/a/b", "/home/paseo/src/repo/.git"), []);
  // Worktrees kept inside the repository.
  assert.deepEqual(sourceMounts({
    worktree: { claimName: "repos", basePath: "/home/paseo/src/repo/.worktrees", subPath: "repo/.worktrees" },
    repository: { claimName: "repos", basePath: "/home/paseo/src", subPath: "" },
  }, "/home/paseo/src/repo/.worktrees/w", "/home/paseo/src/repo/.git"), []);
  // The same claim backs both, with the worktree tree below the source checkout on the PVC.
  assert.deepEqual(sourceMounts({
    worktree: { claimName: "data", basePath: "/w", subPath: "src/repo/trees" },
    repository: { claimName: "data", basePath: "/home/paseo/src", subPath: "src" },
  }, "/w/a", "/home/paseo/src/repo/.git"), []);
  // A broader mapping that only contains the checkout (an ancestor) exposes nothing extra: mounted.
  assert.equal(sourceMounts({
    worktree: { claimName: "wt", basePath: "/home/paseo", subPath: "home" },
    repository: { claimName: "repos", basePath: "/home/paseo/src", subPath: "src" },
  }, "/home/paseo/.paseo/worktrees/a/b", "/home/paseo/src/repo/.git").length, 1);
  // Docker profiles fail clearly instead of a generic admission denial.
  assert.throws(() => buildPod("sbx-a", "p", "docker", {
    image: "i", docker: { enabled: true, image: "d" },
    worktree: { claimName: "wt", basePath: "/w" }, repository: { claimName: "repos", basePath: "/home/paseo/src/repo" },
  }, { root: "/w/a/b", gitDir: "/home/paseo/src/repo/.git", git: { layout: "linked", admin: "b" } }, { name: "o", uid: "u" }), /cannot launch it/);
  // Separate storage: mounted.
  assert.equal(sourceMounts({
    worktree: { claimName: "data", basePath: "/w", subPath: "worktrees" },
    repository: { claimName: "data", basePath: "/home/paseo/src", subPath: "src" },
  }, "/w/a", "/home/paseo/src/repo/.git").length, 1);
});

test("the Git directory is read-only, with only objects, refs, logs and the workspace's admin directory writable", async () => {
  const { buildPod, sameGitAdmin } = await import("./pod.mjs");
  const profile = {
    image: "i", worktree: { claimName: "wt", basePath: "/w", subPath: "trees" },
    repository: { claimName: "repos", basePath: "/home/paseo/src", subPath: "src" },
  };
  const git = "/home/paseo/src/repo/.git";
  const build = (paths) => buildPod("sbx-a", "p", "standard", profile, paths, { name: "o", uid: "u" });
  const mounts = (paths) => build(paths).spec.containers[0].volumeMounts
    .filter(({ name }) => ["repository", "worktree", "git-worktrees", "git-logs", "git-admin-logs"].includes(name));
  const linked = mounts({ root: "/w/a", gitDir: git, git: { layout: "linked", admin: "a" } });
  assert.deepEqual(linked, [
    { name: "worktree", mountPath: "/w/a", subPath: "trees/a" },
    { name: "repository", mountPath: "/home/paseo/src/repo", subPath: "src/repo", readOnly: true },
    { name: "repository", mountPath: git, subPath: "src/repo/.git", readOnly: true },
    ...["objects", "refs"].map((entry) => ({ name: "repository", mountPath: `${git}/${entry}`, subPath: `src/repo/.git/${entry}` })),
    // Replace refs would swap objects the daemon's Git reads: read-only inside the writable refs.
    { name: "repository", mountPath: `${git}/refs/replace`, subPath: "src/repo/.git/refs/replace", readOnly: true },
    // Reflogs are pod-local: the daemon's Git would append through a symlink planted there.
    { name: "git-logs", mountPath: `${git}/logs` },
    { name: "git-worktrees", mountPath: `${git}/worktrees` },
    { name: "repository", mountPath: `${git}/worktrees/a`, subPath: "src/repo/.git/worktrees/a" },
    { name: "repository", mountPath: `${git}/worktrees/a/commondir`, subPath: "src/repo/.git/worktrees/a/commondir", readOnly: true },
    { name: "repository", mountPath: `${git}/worktrees/a/gitdir`, subPath: "src/repo/.git/worktrees/a/gitdir", readOnly: true },
    { name: "git-admin-logs", mountPath: `${git}/worktrees/a/logs` },
    { name: "worktree", mountPath: "/w/a/.git", subPath: "trees/a/.git", readOnly: true },
  ]);
  assert.deepEqual(build({ root: "/w/a", gitDir: git, git: { layout: "linked", admin: "a" } }).spec.volumes
    .filter(({ name }) => name.startsWith("git-")), ["git-logs", "git-worktrees", "git-admin-logs"].map((name) => ({ name, emptyDir: {} })));
  // A reserved checkout's admin directory is mounted from where it is parked, at its final path.
  const parked = mounts({ root: "/w/a", gitDir: git, git: { layout: "linked", admin: "a", parked: true } });
  assert.deepEqual(parked.filter(({ mountPath }) => mountPath.startsWith(`${git}/worktrees/a`)).map(({ subPath }) => subPath), [
    "src/repo/.git/paseo-sandbox-reserved/a", "src/repo/.git/paseo-sandbox-reserved/a/commondir",
    "src/repo/.git/paseo-sandbox-reserved/a/gitdir", undefined,
  ]);
  // A standalone checkout's .git is a read-only mount point: it can't be written or renamed away.
  assert.deepEqual(mounts({ root: "/w/a", git: { layout: "standalone" } }), [
    { name: "worktree", mountPath: "/w/a", subPath: "trees/a" },
    { name: "worktree", mountPath: "/w/a/.git", subPath: "trees/a/.git", readOnly: true },
    ...["objects", "refs"].map((entry) => ({ name: "worktree", mountPath: `/w/a/.git/${entry}`, subPath: `trees/a/.git/${entry}` })),
    { name: "worktree", mountPath: "/w/a/.git/refs/replace", subPath: "trees/a/.git/refs/replace", readOnly: true },
    { name: "git-logs", mountPath: "/w/a/.git/logs" },
  ]);
  assert.deepEqual(mounts({ root: "/w/a", git: { layout: "none" } }), [{ name: "worktree", mountPath: "/w/a", subPath: "trees/a" }]);
  const pod = build({ root: "/w/a", gitDir: git, git: { layout: "linked", admin: "a", parked: true } });
  assert.equal(pod.metadata.annotations["paseo.dev/git-layout"], "linked");
  assert.equal(pod.metadata.annotations["paseo.dev/git-admin"], "paseo-sandbox-reserved/a");
  // A claimed warm pod still matches its launch, which reports the admin directory where it is now.
  assert.ok(sameGitAdmin("paseo-sandbox-reserved/a", "worktrees/a"));
  assert.ok(sameGitAdmin("worktrees/a", "worktrees/a"));
  assert.ok(!sameGitAdmin("paseo-sandbox-reserved/a", "worktrees/b"));
  assert.ok(!sameGitAdmin(undefined, "worktrees/a"));
  // Launches from plugins that don't report the layout, and malformed layouts, are refused.
  for (const paths of [
    { root: "/w/a" }, { root: "/w/a", gitDir: git }, { root: "/w/a", gitDir: git, git: { layout: "linked", admin: "../x" } },
    { root: "/w/a", gitDir: git, git: { layout: "linked", admin: ".." } }, { root: "/w/a", gitDir: git, git: { layout: "standalone" } },
    { root: "/w/a", git: { layout: "linked", admin: "a" } }, { root: "/w/a", gitDir: git, git: { layout: "linked", admin: "a", extra: 1 } },
  ]) {
    assert.throws(() => build(paths), /Git layout/);
  }
});

test("mount rows carry generated names, groups and per-workspace placeholders", async () => {
  const { requiredProfileMounts } = await import("./pod.mjs");
  const profile = {
    image: "i",
    worktree: { claimName: "home", basePath: "/home/paseo/.paseo/worktrees", subPath: ".paseo/worktrees", pathDepth: 2 },
    repository: { claimName: "home", basePath: "/home/paseo/src", subPath: "src", pathDepth: 4 },
    sharedHome: { claimName: "home", mounts: [
      { subPath: ".paseo-sandbox/credentials/.claude/.credentials.json", mountPath: "/home/paseo/.claude/.credentials.json", access: "ro" },
      { subPath: ".paseo-sandbox/credentials/.claude/settings.json", mountPath: "/home/paseo/.claude/settings.json", access: "ro" },
      { subPath: ".paseo-sandbox/credentials/.codex/auth.json", mountPath: "/home/paseo/.codex/auth.json", access: "ro" },
      { subPath: ".paseo-sandbox/credentials/.codex/config.toml", mountPath: "/home/paseo/.codex/config.toml", access: "ro" },
    ] },
    sessionPersistence: { claimName: "sessions", gid: 1000, harnesses: {
      claude: { configDir: "/home/paseo/.claude" }, codex: { configDir: "/home/paseo/.codex" },
    } },
  };
  const rows = requiredProfileMounts(profile).map(({ group, name, sandbox, access }) => [group, name, sandbox, access]);
  assert.deepEqual(rows, [
    ["Workspace", "Paseo worktree", "/home/paseo/.paseo/worktrees/<project-hash>/<worktree>", "rw"],
    ["Workspace", "Source code", "/home/paseo/src/<host>/<owner>/<repository>", "ro"],
    ["Workspace", "Git metadata", "/home/paseo/src/<host>/<owner>/<repository>/.git", "ro"],
    ["Workspace", "Git objects", "/home/paseo/src/<host>/<owner>/<repository>/.git/objects", "rw"],
    ["Workspace", "Git refs", "/home/paseo/src/<host>/<owner>/<repository>/.git/refs", "rw"],
    ["Workspace", "Workspace Git admin", "/home/paseo/src/<host>/<owner>/<repository>/.git/worktrees/<worktree>", "rw"],
    ["Claude", "Claude credentials", "/home/paseo/.claude/.credentials.json", "ro"],
    ["Claude", "Claude settings", "/home/paseo/.claude/settings.json", "ro"],
    ["Codex", "Codex credentials", "/home/paseo/.codex/auth.json", "ro"],
    ["Codex", "Codex settings", "/home/paseo/.codex/config.toml", "ro"],
    ["Internal", "Session slot", "/var/run/paseo-sessions", "rw"],
    ["Claude", "Claude sessions", "/home/paseo/.claude/projects", "rw"],
    ["Codex", "Codex sessions", "/home/paseo/.codex/sessions", "rw"],
    ["Codex", "Codex archived sessions", "/home/paseo/.codex/archived_sessions", "rw"],
  ]);
});

test("SSH files in the shared home get their own group and names", async () => {
  const { requiredProfileMounts } = await import("./pod.mjs");
  const rows = requiredProfileMounts({
    image: "i", worktree: { claimName: "home", basePath: "/w" },
    sharedHome: { claimName: "home", mounts: ["id_ed25519", "known_hosts", "config", "allowed_signers"].map((file) => ({
      subPath: `.paseo-sandbox/ssh/${file}`, mountPath: `/home/paseo/.ssh/${file}`, access: "ro" })) },
    podSpec: { volumes: [{ name: "sandbox-git", configMap: { name: "sandbox-git" } }] },
    container: { volumeMounts: [{ name: "sandbox-git", mountPath: "/home/paseo/.config/paseo-sandbox/git", readOnly: true }] },
  }).filter(({ group }) => group === "SSH");
  assert.deepEqual(rows.map(({ group, name }) => [group, name]), [
    ["SSH", "SSH git settings"],
    ["SSH", "SSH key (id_ed25519)"], ["SSH", "SSH known hosts"], ["SSH", "SSH config"], ["SSH", "SSH allowed_signers"],
  ]);
});

test("every sandbox with Git metadata turns off automatic gc and maintenance, composed with the profile's own Git settings", async () => {
  const { buildPod, composeGitEnvironment, keptEnvironmentFor } = await import("./pod.mjs");
  const { createPolicy } = await import("./policy.mjs");
  const base = { image: "i", worktree: { claimName: "wt", basePath: "/w" }, repository: { claimName: "repos", basePath: "/home/paseo/src" } };
  const linked = { root: "/w/a", gitDir: "/home/paseo/src/r/.git", git: { layout: "linked", admin: "a" } };
  const build = (profile, paths = linked) => buildPod("sbx-a", "p", "standard", profile, paths, { name: "o", uid: "u" });
  const env = (profile, paths) => Object.fromEntries((build(profile, paths).spec.containers[0].env ?? []).map(({ name, value }) => [name, value]));
  assert.deepEqual(env(base), {
    GIT_CONFIG_KEY_0: "gc.auto", GIT_CONFIG_VALUE_0: "0", GIT_CONFIG_KEY_1: "maintenance.auto", GIT_CONFIG_VALUE_1: "false", GIT_CONFIG_COUNT: "2",
  });
  assert.deepEqual(env(base, { root: "/w/a", git: { layout: "standalone" } }).GIT_CONFIG_COUNT, "2");
  assert.deepEqual(env(base, { root: "/w/a", git: { layout: "none" } }), {});
  // An administrator's own entries, like Lab's monorepo insteadOf and ssh command, are kept and renumbered around.
  const overlay = { ...base, container: { env: [
    { name: "GIT_SSH_COMMAND", value: "ssh -i /home/paseo/.ssh/deploy" },
    { name: "GIT_CONFIG_COUNT", value: "1" },
    { name: "GIT_CONFIG_KEY_0", value: "url.git@github.com:org/.insteadOf" },
    { name: "GIT_CONFIG_VALUE_0", value: "https://github.com/org/" },
  ] } };
  assert.deepEqual(env(overlay), {
    GIT_SSH_COMMAND: "ssh -i /home/paseo/.ssh/deploy",
    GIT_CONFIG_KEY_0: "url.git@github.com:org/.insteadOf", GIT_CONFIG_VALUE_0: "https://github.com/org/",
    GIT_CONFIG_KEY_1: "gc.auto", GIT_CONFIG_VALUE_1: "0", GIT_CONFIG_KEY_2: "maintenance.auto", GIT_CONFIG_VALUE_2: "false",
    GIT_CONFIG_COUNT: "3",
  });
  // Every Git variable the pod sets, and those it relies on, keep the pod's values over a launch's forwarded ones.
  const kept = keptEnvironmentFor(build(overlay));
  for (const name of ["GIT_SSH_COMMAND", "GIT_SSH", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_2", "GIT_CONFIG_VALUE_0",
    "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"]) assert.ok(kept.includes(name), name);
  // Entries Git would read inconsistently are refused, at startup and at build.
  for (const bad of [
    [{ name: "GIT_CONFIG_KEY_0", value: "a.b" }, { name: "GIT_CONFIG_VALUE_0", value: "c" }],
    [{ name: "GIT_CONFIG_COUNT", value: "2" }, { name: "GIT_CONFIG_KEY_0", value: "a.b" }, { name: "GIT_CONFIG_VALUE_0", value: "c" }],
    [{ name: "GIT_CONFIG_COUNT", value: "1" }, { name: "GIT_CONFIG_KEY_0", value: "a.b" }, { name: "GIT_CONFIG_VALUE_0", value: "c" },
      { name: "GIT_CONFIG_KEY_5", value: "x.y" }],
    [{ name: "GIT_CONFIG_COUNT", valueFrom: { configMapKeyRef: { name: "c", key: "k" } } }],
    [{ name: "GIT_CONFIG_COUNT", value: "x" }],
  ]) {
    assert.throws(() => composeGitEnvironment(bad), /GIT_CONFIG/);
    assert.throws(() => createPolicy({ profiles: { standard: { ...base, container: { env: bad } } } }), /GIT_CONFIG/);
  }
});

test("submodule repositories get objects and refs writable, pod-local reflogs and their own admin directory, in main", async () => {
  const { buildPod, parseSubmodules } = await import("./pod.mjs");
  const profile = { image: "i", worktree: { claimName: "wt", basePath: "/w" }, repository: { claimName: "repos", basePath: "/home/paseo/src", subPath: "src" } };
  const git = "/home/paseo/src/r/.git";
  const submodules = [{ module: "ops/pre", admin: "a" }, { module: "ops/pre/modules/nested", admin: "a" }];
  const pod = buildPod("sbx-a", "p", "standard", profile, { root: "/w/a", gitDir: git, git: { layout: "linked", admin: "a", submodules } },
    { name: "o", uid: "u" });
  const mounts = pod.spec.containers[0].volumeMounts.filter(({ mountPath }) => mountPath.startsWith(`${git}/modules/`));
  const expect = (module, index) => {
    const base = `${git}/modules/${module}`;
    const sub = `src/r/.git/modules/${module}`;
    return [
      { name: "repository", mountPath: `${base}/objects`, subPath: `${sub}/objects` },
      { name: "repository", mountPath: `${base}/refs`, subPath: `${sub}/refs` },
      { name: "repository", mountPath: `${base}/refs/replace`, subPath: `${sub}/refs/replace`, readOnly: true },
      { name: "git-submodule-logs", mountPath: `${base}/logs`, subPath: `${index}/logs` },
      { name: "repository", mountPath: `${base}/worktrees/a`, subPath: `${sub}/worktrees/a` },
      { name: "repository", mountPath: `${base}/worktrees/a/commondir`, subPath: `${sub}/worktrees/a/commondir`, readOnly: true },
      { name: "repository", mountPath: `${base}/worktrees/a/gitdir`, subPath: `${sub}/worktrees/a/gitdir`, readOnly: true },
      { name: "git-submodule-logs", mountPath: `${base}/worktrees/a/logs`, subPath: `${index}/admin-logs` },
    ];
  };
  assert.deepEqual(mounts, [...expect("ops/pre", 0), ...expect("ops/pre/modules/nested", 1)]);
  assert.deepEqual(pod.spec.volumes.filter(({ name }) => name === "git-submodule-logs"), [{ name: "git-submodule-logs", emptyDir: {} }]);
  assert.equal(pod.metadata.annotations["paseo.dev/git-submodules"], "ops/pre:a,ops/pre/modules/nested:a");
  assert.ok(pod.spec.containers.slice(1).every((c) => !c.volumeMounts?.some(({ mountPath }) => mountPath.includes("/modules/"))));
  // The list is validated, and capped: above 128 the launch fails with a clear message.
  for (const bad of [[{ module: "../x", admin: "a" }], [{ module: "/abs", admin: "a" }], [{ module: "a/./b", admin: "a" }],
    [{ module: "a", admin: ".." }], [{ module: "a", admin: "a" }, { module: "a", admin: "b" }], [{ module: "a", admin: "a", extra: 1 }], "x"]) {
    assert.throws(() => parseSubmodules(bad), /Invalid Git layout/);
  }
  assert.throws(() => parseSubmodules(Array.from({ length: 129 }, (_, i) => ({ module: `m${i}`, admin: "a" }))), /at most 128/);
  assert.equal(parseSubmodules(Array.from({ length: 128 }, (_, i) => ({ module: `m${i}`, admin: "a" }))).length, 128);
  assert.equal(buildPod("sbx-a", "p", "standard", profile, { root: "/w/a", gitDir: git, git: { layout: "linked", admin: "a" } }, { name: "o", uid: "u" })
    .metadata.annotations["paseo.dev/git-submodules"], "");
});

test("a pod reports the submodules it mounts writable", () => {
  const list = [{ module: "s0", admin: "wt" }, { module: "s0/modules/nest", admin: "wt1" }];
  assert.deepEqual(mountedSubmodules(submoduleAnnotation(list)), ["s0", "s0/modules/nest"]);
  assert.deepEqual(mountedSubmodules(""), []);
});
