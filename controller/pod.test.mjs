import assert from "node:assert/strict";
import test from "node:test";
import { buildPod } from "./pod.mjs";

const owner = { apiVersion: "v1", kind: "Service", name: "controller", uid: "service-uid" };
const root = "/paseo/worktrees/demo";
const profile = { image: "sandbox:test", worktree: { claimName: "shared", basePath: "/paseo/worktrees", subPath: "worktrees" } };
const build = (id, spec = profile) => buildPod("sandbox", "daemon", id, spec, { root }, owner);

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
      { root: "/home/paseo/.paseo/worktrees/abc/w", gitDir: "/home/paseo/src/github.com/org/repo/.git" }, { name: "o", uid: "u" });
    const mounts = pod.spec.containers[0].volumeMounts.filter(({ name }) => name === "repository");
    const prefix = repository.subPath ? "src/" : "";
    assert.deepEqual(mounts, [
      { name: "repository", mountPath: "/home/paseo/src/github.com/org/repo", subPath: `${prefix}github.com/org/repo`, readOnly: true },
      { name: "repository", mountPath: "/home/paseo/src/github.com/org/repo/.git", subPath: `${prefix}github.com/org/repo/.git` },
    ]);
    assert.equal(pod.spec.volumes.filter(({ name }) => name === "repository").length, 1);
  }
});

test("the source checkout is not mounted when it would expose a whole volume or other checkouts", () => {
  const sourceMounts = (profile, root, gitDir) => buildPod("sbx-a", "p", "standard", { image: "i", ...profile },
    { root, gitDir }, { name: "o", uid: "u" }).spec.containers[0].volumeMounts
    .filter(({ name, readOnly }) => name === "repository" && readOnly);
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
  }, { root: "/w/a/b", gitDir: "/home/paseo/src/repo/.git" }, { name: "o", uid: "u" }), /cannot launch it/);
  // Separate storage: mounted.
  assert.equal(sourceMounts({
    worktree: { claimName: "data", basePath: "/w", subPath: "worktrees" },
    repository: { claimName: "data", basePath: "/home/paseo/src", subPath: "src" },
  }, "/w/a", "/home/paseo/src/repo/.git").length, 1);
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
    ["Workspace", "Git metadata", "/home/paseo/src/<host>/<owner>/<repository>/.git", "rw"],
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
