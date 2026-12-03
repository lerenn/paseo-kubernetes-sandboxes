import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import { createPolicy, requireMcpRelay, sandboxName, volumeSubPath } from "./policy.mjs";
import { buildPod, requiredProfileMounts } from "./pod.mjs";

const profile = { image: "sandbox:test", worktree: { claimName: "shared", basePath: "/worktrees", subPath: "paseo" } };
const unsetResources = (kind, name) => ({ kind, name, requests: {}, limits: {} });
const token = "a".repeat(43);
const hash = createHash("sha256").update(token).digest("hex");
const config = {
  allowDirect: true,
  profiles: { default: profile, restricted: profile },
  principals: { daemon: { tokenSha256: hash, profiles: ["default"] } },
};

test("controller tokens scope profile access and workspace identity", () => {
  const policy = createPolicy(config);
  const principal = policy.authenticateDirect("Bearer " + token);
  assert.equal(principal, "daemon");
  assert.equal(policy.authenticateDirect("Bearer " + "b".repeat(43)), null);
  assert.equal(policy.authenticateDirect(undefined), null);
  assert.deepEqual(policy.profilesFor(principal), [{ id: "default", label: "default", privileged: false, resources: [unsetResources("main", "main")] }]);
  assert.equal(policy.profileFor(principal, "restricted"), undefined);
  assert.notEqual(sandboxName(principal, "workspace"), sandboxName("another-daemon", "workspace"));
});

test("shared workspace mounts stay below the configured base", () => {
  assert.equal(volumeSubPath(profile.worktree, "/worktrees/project one"), "paseo/project one");
  for (const path of ["/worktrees", "/worktrees2/project", "/worktrees/../etc", "project", "/worktrees/project/"]) {
    assert.throws(() => volumeSubPath(profile.worktree, path));
  }
  assert.throws(() => createPolicy({
    ...config,
    profiles: { default: { ...profile, worktree: { ...profile.worktree, subPath: "../outside" } } },
  }));
});

test("Docker visibility requires an explicit enabled profile and principal allowlist", () => {
  const standard = profile;
  const docker = {
    ...profile,
    container: { resources: { requests: { cpu: 1, memory: "256Mi" }, limits: { memory: "1Gi" } } },
    sidecars: [{ name: "cache", resources: { limits: { "ephemeral-storage": "3Gi" } } }],
    docker: { enabled: true, image: "docker:dind", sizeLimit: "20Gi", resources: { requests: { cpu: "250m" } } },
    podSpec: { initContainers: [{ name: "prepare" }] },
  };
  const scoped = createPolicy({
    profiles: { standard, docker },
    principals: {
      normal: { gatewayIdentity: "gateway.internal.test", profiles: ["standard"] },
      trusted: { gatewayIdentity: "gateway.internal.test", profiles: ["docker"] },
    },
  });
  assert.deepEqual(scoped.profilesFor("normal"), [{ id: "standard", label: "Pod", privileged: false, resources: [unsetResources("main", "main")] }]);
  assert.deepEqual(scoped.profilesFor("trusted"), [{ id: "docker", label: "Pod (+ Docker) (privileged)", privileged: true, resources: [
    { ...unsetResources("main", "main"), requests: { cpu: "1", memory: "256Mi" }, limits: { memory: "1Gi" } },
    { ...unsetResources("sidecar", "cache"), limits: { "ephemeral-storage": "3Gi" } },
    { ...unsetResources("sidecar", "docker"), requests: { cpu: "250m" } },
    unsetResources("init", "prepare"),
  ] }]);
  assert.equal(scoped.profileFor("normal", "docker"), undefined);
  const literal = createPolicy({
    profiles: { docker: { ...docker, label: "K8s + Docker", appendPrivilegedSuffix: false } },
    principals: { trusted: { gatewayIdentity: "gateway.internal.test", profiles: ["docker"] } },
  }).profilesFor("trusted")[0];
  assert.equal(literal.label, "K8s + Docker");
  assert.equal(literal.privileged, true);
  assert.throws(() => createPolicy({ profiles: { standard: docker } }), /separate profile/);
  assert.throws(() => createPolicy({ profiles: { docker: profile } }), /Enable the Docker sidecar/);
  assert.throws(() => createPolicy({ profiles: {
    standard: { ...standard, sidecars: [{ securityContext: { privileged: true } }] },
  } }), /controller-managed Docker sidecar/);
});

test("controller rejects legacy bearer tokens without explicit migration mode", () => {
  assert.throws(() => createPolicy({ ...config, allowDirect: false }), /explicit opt-in/);
  const policy = createPolicy({
    ...config,
    allowDirect: false,
    principals: { daemon: { gatewayIdentity: "gateway.internal.test", profiles: ["default"] } },
  });
  assert.equal(policy.authenticateDirect("Bearer " + token), null);
  assert.equal(policy.authenticateGateway({ authorized: false }, "daemon"), null);
});

test("shared home requires explicit, isolated per-profile mounts", () => {
  const mount = { subPath: ".paseo-sandbox/credentials/.codex/auth.json", mountPath: "/home/paseo/.codex/auth.json", access: "ro" };
  const sharedHome = { claimName: "home", mounts: [mount] };
  const worktree = { ...profile.worktree, claimName: "home", subPath: ".paseo/worktrees", pathDepth: 2 };
  const optedIn = { ...profile, worktree, sharedHome };
  const policyFor = (spec) => createPolicy({ ...config, profiles: { default: spec } });
  assert.equal(policyFor(optedIn).profileFor("daemon", "default"), optedIn);
  assert.equal(volumeSubPath(worktree, "/worktrees/project/slug"), ".paseo/worktrees/project/slug");
  for (const root of ["/worktrees/project", "/worktrees/project/slug/child"]) {
    assert.throws(() => volumeSubPath(worktree, root), /configured depth/);
  }
  for (const change of [
    { subPath: "" }, { subPath: "." }, { subPath: "../auth" }, { subPath: "config/../auth" },
    { subPath: "/auth" }, { subPath: ".paseo/config.json" }, { subPath: ".codex" }, { subPath: ".paseo" },
    { mountPath: "/home/paseo" }, { mountPath: "/home/paseo/../auth" },
    { mountPath: "/home/paseo/.paseo/db" }, { mountPath: "/home/paseo/.claude" },
    { mountPath: "/run/paseo-docker" }, { access: undefined }, { access: "readwrite" },
    { subPathExpr: "$(AUTH)" },
  ]) {
    assert.throws(() => policyFor({ ...optedIn, sharedHome: { ...sharedHome, mounts: [{ ...mount, ...change }] } }),
      /Shared home mounts require/);
  }
  assert.throws(() => policyFor({ ...optedIn, worktree: profile.worktree }), /pathDepth/);
  assert.throws(() => policyFor({ ...optedIn, repository: { ...worktree, subPath: ".paseo-sandbox" } }), /separate from/);
  assert.throws(() => policyFor({
    ...optedIn, podSpec: { volumes: [{ name: "bypass", persistentVolumeClaim: { claimName: "home" } }] },
  }), /controller-managed volume/);
  assert.throws(() => policyFor({
    ...optedIn, sidecars: [{ volumeMounts: [{ name: "shared-home", mountPath: "/bypass" }] }],
  }), /main container/);
  assert.throws(() => policyFor({
    ...optedIn, container: { volumeMounts: [{ name: "other", mountPath: "/home/paseo/.codex" }] },
  }), /destinations must be disjoint/);
  assert.throws(() => policyFor({
    ...optedIn, sharedHome: { ...sharedHome, mounts: [mount, { ...mount, mountPath: "/home/paseo/alias" }] },
  }), /sources must be disjoint/);
});

test("session storage claims and effective session paths stay private to the controller and main container", () => {
  const sessionPersistence = {
    claimName: "agent-sessions",
    gid: 1000,
    harnesses: { claude: { configDir: "/home/paseo/.claude" }, codex: { configDir: "/home/paseo/.codex" } },
  };
  const enabled = {
    ...profile,
    sessionPersistence,
    container: { securityContext: { runAsUser: 1000, runAsGroup: 1000 } },
  };
  const policyFor = (spec, restricted = profile) =>
    createPolicy({ ...config, profiles: { default: spec, restricted } });
  assert.equal(policyFor(enabled).profileFor("daemon", "default"), enabled);
  assert.throws(() => policyFor(enabled, { ...profile, worktree: {
    ...profile.worktree, claimName: sessionPersistence.claimName,
  } }), /cannot also be used for other sandbox mounts/);
  assert.throws(() => policyFor({
    ...enabled,
    container: {
      ...enabled.container,
      volumeMounts: [{ name: "shared", mountPath: "/home/paseo/.codex/sessions" }],
    },
  }), /disjoint session directories/);
  assert.throws(() => policyFor({
    ...enabled, sessionPersistence: { ...sessionPersistence, harnesses: { unknown: { configDir: "/config" } } },
  }), /supported harnesses/);
  assert.throws(() => policyFor({
    ...enabled, podSpec: { securityContext: { fsGroup: 1000 } },
  }), /without fsGroup/);
  assert.throws(() => policyFor(enabled, {
    ...enabled, container: { securityContext: { runAsUser: 1001, runAsGroup: 1000 } },
  }), /same UID/);
  const slotPod = buildPod("sbx-" + "a".repeat(32), "daemon", "default", enabled, { root: "/worktrees/one", git: { layout: "none" } }, { name: "backend" });
  assert.equal(slotPod.spec.containers[0].volumeMounts.find(({ name }) => name === "session-storage").subPath,
    "data/slots/sbx-" + "a".repeat(32));
  assert.throws(() => policyFor({
    ...enabled, optionalMounts: { data: { claimName: sessionPersistence.claimName, subPath: "data", mountPath: "/home/paseo/mounts/data" } },
  }), /dedicated PVCs/);
  const rows = requiredProfileMounts(enabled);
  assert.deepEqual(rows.filter(({ source }) => /[Ss]ession/.test(source)).map(({ label, source, destination, container }) =>
    [label, source, destination, container]), [
    ["Session storage", "PVC agent-sessions:/data/slots/<pod>", "/var/run/paseo-sessions", "main"],
    ["Claude projects", "Session storage:/<workspace>/claude/projects", "/home/paseo/.claude/projects", "main"],
    ["Codex sessions", "Session storage:/<workspace>/codex/sessions", "/home/paseo/.codex/sessions", "main"],
    ["Codex archived sessions", "Session storage:/<workspace>/codex/archived_sessions", "/home/paseo/.codex/archived_sessions", "main"],
  ]);
});

test("warmPoolCount matches the chart's 0-64 bound", () => {
  const withCount = (warmPoolCount) => createPolicy({ ...config, profiles: { default: { ...profile, warmPoolCount } } });
  for (const valid of [0, 1, 64]) assert.doesNotThrow(() => withCount(valid));
  assert.equal(withCount(64).profilesFor("daemon")[0].warmPoolCount, 64);
  for (const invalid of [-1, 65, 1.5, "1", 2147483647]) {
    assert.throws(() => withCount(invalid), /warmPoolCount must be an integer between 0 and 64/);
  }
});

test("shared home never mounts the daemon's own credential files or a writable credential mirror", () => {
  const base = { ...profile, worktree: { ...profile.worktree, pathDepth: 1 } };
  const withHome = (mounts) => createPolicy({ ...config, profiles: { default: { ...base,
    sharedHome: { claimName: "paseo-home", mounts } } } });
  const mount = (subPath, access = "ro", file = subPath.replace(/^\.paseo-sandbox\/credentials\//, "")) =>
    ({ subPath, mountPath: "/home/paseo/" + file, access });
  // The preset's mirror files, read-only.
  withHome([mount(".paseo-sandbox/credentials/.claude/.credentials.json"), mount(".paseo-sandbox/credentials/.codex/config.toml")]);
  for (const mounts of [
    [mount(".claude/.credentials.json")],
    [mount(".codex/auth.json", "ro")],
    [mount(".paseo-sandbox/credentials/.claude/.credentials.json", "rw")],
    [{ subPath: ".paseo-sandbox", mountPath: "/home/paseo/mirror", access: "ro" }],
    [{ subPath: ".paseo-sandbox/credentials", mountPath: "/home/paseo/mirror", access: "rw" }],
    [{ subPath: ".paseo-sandbox/credentials/.claude/other.json", mountPath: "/home/paseo/other.json", access: "ro" }],
  ]) {
    assert.throws(() => withHome(mounts), /daemon's own credential files/, JSON.stringify(mounts));
  }
});

test("profile descriptions are validated one-line text and listed for Execution", () => {
  const principals = { daemon: { gatewayIdentity: "gateway.internal.test", profiles: ["default"] } };
  const described = createPolicy({ profiles: { default: { ...profile, label: "Pod", description: "  A plain workspace pod " } }, principals });
  assert.equal(described.profilesFor("daemon")[0].description, "A plain workspace pod");
  assert.equal("description" in createPolicy({ profiles: { default: profile }, principals }).profilesFor("daemon")[0], false);
  for (const description of ["", "   ", "x".repeat(201), "two\nlines", 7]) {
    assert.throws(() => createPolicy({ profiles: { default: { ...profile, description } }, principals }), /description must be one line/);
  }
});

test("the controller requires the MCP relay on every profile", () => {
  const relay = { upstreamURL: "https://mcp.internal.test/mcp/agents", caSecretName: "mcp-ca", image: "controller:test" };
  assert.doesNotThrow(() => requireMcpRelay({ standard: { ...profile, mcpRelay: relay }, docker: { ...profile, mcpRelay: relay } }));
  assert.throws(() => requireMcpRelay({ standard: { ...profile, mcpRelay: relay }, docker: profile }),
    /Profiles docker have no MCP relay\. Set controller\.sandbox\.mcpRelay/);
});

test("profileChange is graceful by default, immediate on request, and nothing else", () => {
  const with_ = (value) => ({ ...config, profiles: { ...config.profiles, default: { ...profile, profileChange: value } } });
  assert.equal(createPolicy(config).profileChange("default"), "graceful");
  assert.equal(createPolicy(with_("immediate")).profileChange("default"), "immediate");
  assert.throws(() => createPolicy(with_("sometimes")), /profileChange must be graceful or immediate/);
});

test("a rollout distinguishes profile and controller release changes", async (t) => {
  const { podProfileRevision, podSettingsRevision, podStalenessReason } = await import("./policy.mjs");
  const base = { ...profile, container: { resources: { limits: { memory: "1Gi" } } } };
  const pod = (annotations) => ({ metadata: { annotations } });
  const legacy = pod({ "paseo.dev/profile-revision": podProfileRevision(base) });
  const preRollout = pod({ ...legacy.metadata.annotations, "paseo.dev/settings-revision": podSettingsRevision(base) });
  const resourcesChanged = { ...base, container: { resources: { limits: { memory: "2Gi" } } } };
  const cosmetic = { ...base, label: "Pod", description: "x", idleMinutes: 5, warmPoolCount: 3, profileChange: "immediate" };

  const original = process.env.PASEO_SANDBOX_POD_REVISION;
  t.after(() => {
    if (original === undefined) delete process.env.PASEO_SANDBOX_POD_REVISION;
    else process.env.PASEO_SANDBOX_POD_REVISION = original;
  });
  delete process.env.PASEO_SANDBOX_POD_REVISION;
  assert.equal(podStalenessReason(preRollout, base), undefined);
  assert.equal(podStalenessReason(legacy, cosmetic), "ProfileChanged");
  assert.equal(podStalenessReason(preRollout, cosmetic), undefined);
  assert.equal(podStalenessReason(preRollout, resourcesChanged), "ProfileChanged");

  process.env.PASEO_SANDBOX_POD_REVISION = "new-release";
  const current = pod({ ...preRollout.metadata.annotations, "paseo.dev/sandbox-pod-revision": "new-release" });
  assert.equal(podStalenessReason(current, base), undefined);
  assert.equal(podStalenessReason(current, resourcesChanged), "ProfileChanged");
  assert.equal(podStalenessReason(preRollout, base), "SandboxUpdated");
  assert.equal(podStalenessReason(preRollout, resourcesChanged), "SandboxUpdated");
  assert.equal(podStalenessReason(pod({ ...current.metadata.annotations, "paseo.dev/sandbox-pod-revision": "old-release" }), base), "SandboxUpdated");
});
