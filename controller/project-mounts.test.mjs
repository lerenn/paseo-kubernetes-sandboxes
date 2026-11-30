import assert from "node:assert/strict";
import { test } from "node:test";
import { trustedProjectMounts } from "./project-mounts.mjs";

const profile = {
  worktree: { claimName: "home", basePath: "/home/paseo/.paseo/worktrees", subPath: ".paseo/worktrees" },
  trustedSharedProjects: {
    daemonHome: "/home/paseo",
    projects: [{ claimName: "projects", basePath: "/srv/projects", subPath: "projects" }],
  },
  sharedHome: { claimName: "home", mounts: [{ mountPath: "/home/paseo/.codex/auth.json", subPath: ".codex/auth.json" }] },
};

test("trusted mounts share the configured worktree root and exact registered project paths", () => {
  const project = { root: "/srv/projects/one", gitDir: "/srv/projects/main/.git" };
  assert.deepEqual(trustedProjectMounts(profile, [project]), [
    { claimName: "home", mountPath: "/home/paseo/.paseo/worktrees", subPath: ".paseo/worktrees" },
    { claimName: "projects", mountPath: "/srv/projects/main/.git", subPath: "projects/main/.git" },
    { claimName: "projects", mountPath: "/srv/projects/one", subPath: "projects/one" },
  ]);
  assert.equal(trustedProjectMounts(profile, []).length, 1);
});

test("trusted mounts reject unmappable paths, home aliases and Docker", () => {
  for (const root of ["/srv/other", "/srv/projects/../other", "/srv/projects/one/"]) {
    assert.throws(() => trustedProjectMounts(profile, [{ root }]));
  }
  assert.throws(() => trustedProjectMounts({
    ...profile,
    trustedSharedProjects: { ...profile.trustedSharedProjects,
      projects: [{ claimName: "home", basePath: "/srv", subPath: ".codex" }] },
  }, [{ root: "/srv/auth.json" }]), /overlap selected provider files/);
  assert.throws(() => trustedProjectMounts({ ...profile, docker: { enabled: true } }, []), /Standard/);
});

test("accepts individually mounted projects under a dedicated source directory in daemon home", () => {
  const hostProfile = {
    ...profile,
    trustedSharedProjects: {
      daemonHome: "/home/paseo",
      projects: [{ claimName: "home", basePath: "/home/paseo/src", subPath: "src" }],
    },
  };
  assert.deepEqual(trustedProjectMounts(hostProfile, [{ root: "/home/paseo/src/repo" }]).at(-1), {
    claimName: "home", mountPath: "/home/paseo/src/repo", subPath: "src/repo",
  });
  for (const path of ["/home/paseo/.ssh", "/home/paseo/.paseo", "/home/paseo"]) {
    assert.throws(() => trustedProjectMounts({
      ...hostProfile,
      trustedSharedProjects: { daemonHome: "/home/paseo", projects: [{ claimName: "home", basePath: path, subPath: "src" }] },
    }, [{ root: path + "/repo" }]));
  }
});
